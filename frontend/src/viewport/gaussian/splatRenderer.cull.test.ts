import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sortSpy = vi.fn();
vi.mock("./splatSortCompute", () => ({
  MAX_WORKGROUPS_PER_DIM: 65535,
  GpuSplatSorter: class {
    drawArgsBuffer = { label: "draw-args" };
    resize = vi.fn();
    sort = sortSpy;
    dispose = vi.fn();
  },
}));

import { SplatRenderer } from "./splatRenderer";
import { splatStrideForDegree } from "./splatPipeline";
import { GAUSSIAN_SPLAT_LAYOUT_VERSION } from "./splatLayout";
import type { SplatSorter } from "./splatSortController";
import type { CameraState } from "../cameraController";

const camera = {
  position: [0, -10, 5],
  target: [0, 0, 0],
  up: [0, 0, 1],
  fovY: Math.PI / 4,
  near: 0.1,
  far: 1000,
} as CameraState;

function device(): GPUDevice {
  return {
    createBuffer: (d: { size: number }) => ({
      size: d.size,
      destroy() {},
      mapAsync: () => Promise.resolve(),
      getMappedRange: () => new Uint32Array([4, 1234, 0, 0]).buffer,
      unmap() {},
    }),
    createCommandEncoder: () => ({ copyBufferToBuffer: vi.fn(), finish: () => ({}) }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBindGroup: () => ({}),
    createComputePipeline: () => ({}),
    queue: { writeBuffer: vi.fn(), writeTexture: vi.fn(), submit: vi.fn() },
    limits: {
      maxTextureDimension2D: 64,
      maxTextureArrayLayers: 256,
      maxBufferSize: 1_073_741_824,
      maxStorageBufferBindingSize: 1_073_741_824,
    },
  } as unknown as GPUDevice;
}

const idleSorter: SplatSorter = { init() {}, sort() {}, dispose() {} };

function makeRenderer(gpu = device()): SplatRenderer {
  const r = new SplatRenderer(gpu, {} as GPUBindGroupLayout, {} as GPURenderPipeline, idleSorter);
  r.upload(new Uint32Array(4 * splatStrideForDegree(0)), 0, GAUSSIAN_SPLAT_LAYOUT_VERSION);
  r.setGpuSort(true);
  return r;
}

describe("SplatRenderer GPU sort frustum culling", () => {
  let now = 1000;
  beforeEach(() => {
    sortSpy.mockClear();
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });

  it("hands the sort the render uniform and per-splat radii to cull against", () => {
    const r = makeRenderer();
    r.onCamera(camera, "3d", 50, 800, 600);
    expect(r.sortGpu({} as GPUCommandEncoder)).toBe(true);

    expect(sortSpy).toHaveBeenCalledTimes(1);
    const cull = sortSpy.mock.calls[0]![7] as { uniformBuffer: unknown; radiiBuffer: unknown; guardNdc: number };
    expect(cull.uniformBuffer).toBeDefined();
    expect(cull.radiiBuffer).toBeDefined();
    expect(cull.guardNdc).toBeGreaterThan(0);
  });

  it("skips the sort for an identical frame", () => {
    const r = makeRenderer();
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    now += 1000;
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy).toHaveBeenCalledTimes(1);
  });

  it("re-sorts when only the viewport changes, because the cull depends on it", () => {
    const r = makeRenderer();
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    now += 1000;
    r.onCamera(camera, "3d", 50, 1600, 600);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy).toHaveBeenCalledTimes(2);
  });

  it("reads back how many splats the last sort kept", async () => {
    const r = makeRenderer();
    expect(await r.readVisibleCount()).toBeNull();
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);

    expect(await r.readVisibleCount()).toBe(1234);
  });

  it("should share an unfinished visible-count readback", async () => {
    const gpu = device();
    const renderer = makeRenderer(gpu);
    renderer.onCamera(camera, "3d", 50, 800, 600);
    renderer.sortGpu({} as GPUCommandEncoder);
    let finishMapping!: () => void;
    const mapping = new Promise<void>((resolve) => { finishMapping = resolve; });
    const staging = {
      mapAsync: vi.fn(() => mapping),
      getMappedRange: () => new Uint32Array([4, 1234, 0, 0]).buffer,
      unmap: vi.fn(),
      destroy: vi.fn(),
    };
    vi.spyOn(gpu, "createBuffer").mockReturnValue(staging as unknown as GPUBuffer);

    const requests = [renderer.readVisibleCount(), renderer.readVisibleCount(), renderer.readVisibleCount()];
    expect(gpu.queue.submit).toHaveBeenCalledTimes(1);
    expect(staging.mapAsync).toHaveBeenCalledTimes(1);
    finishMapping();
    expect(await Promise.all(requests)).toEqual([1234, 1234, 1234]);
    expect(staging.destroy).toHaveBeenCalledTimes(1);
  });

  it("reads the drawn count from the GPU sort's draw arguments", async () => {
    const r = makeRenderer();
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);

    expect(await r.readDrawnCount()).toBe(1234);
  });

  it("reads the drawn count even when a newer sort is encoded while the readback is in flight", async () => {
    const gpu = device();
    const renderer = makeRenderer(gpu);
    renderer.onCamera(camera, "3d", 50, 800, 600);
    renderer.sortGpu({} as GPUCommandEncoder);
    let finishMapping!: () => void;
    const mapping = new Promise<void>((resolve) => { finishMapping = resolve; });
    const staging = {
      mapAsync: vi.fn(() => mapping),
      getMappedRange: () => new Uint32Array([4, 1234, 0, 0]).buffer,
      unmap: vi.fn(),
      destroy: vi.fn(),
    };
    vi.spyOn(gpu, "createBuffer").mockReturnValue(staging as unknown as GPUBuffer);

    const strict = renderer.readVisibleCount();
    const drawn = renderer.readDrawnCount();
    // the camera keeps moving, so the next frame sorts again before the copy has come back
    now += 1000;
    renderer.onCamera(camera, "3d", 50, 1600, 600);
    renderer.sortGpu({} as GPUCommandEncoder);
    finishMapping();

    // the budget feedback must not steer on an outdated count; a display can show it
    expect(await strict).toBeNull();
    expect(await drawn).toBe(1234);
  });

  it("should share an unfinished drawn-count readback", async () => {
    const gpu = device();
    const renderer = makeRenderer(gpu);
    renderer.onCamera(camera, "3d", 50, 800, 600);
    renderer.sortGpu({} as GPUCommandEncoder);
    let finishMapping!: () => void;
    const mapping = new Promise<void>((resolve) => { finishMapping = resolve; });
    const staging = {
      mapAsync: vi.fn(() => mapping),
      getMappedRange: () => new Uint32Array([4, 1234, 0, 0]).buffer,
      unmap: vi.fn(),
      destroy: vi.fn(),
    };
    vi.spyOn(gpu, "createBuffer").mockReturnValue(staging as unknown as GPUBuffer);

    const requests = [renderer.readDrawnCount(), renderer.readDrawnCount(), renderer.readDrawnCount()];
    expect(gpu.queue.submit).toHaveBeenCalledTimes(1);
    finishMapping();

    expect(await Promise.all(requests)).toEqual([1234, 1234, 1234]);
    expect(staging.destroy).toHaveBeenCalledTimes(1);
  });

  it("reports the CPU sort's visible prefix as the drawn count while the GPU sort is off", async () => {
    const r = makeRenderer();
    r.setGpuSort(false);

    expect(await r.readDrawnCount()).toBe(4);
  });

  it("should destroy failed readback buffers and allow another readback", async () => {
    const gpu = device();
    const renderer = makeRenderer(gpu);
    renderer.onCamera(camera, "3d", 50, 800, 600);
    renderer.sortGpu({} as GPUCommandEncoder);
    const staging = {
      mapAsync: vi.fn().mockRejectedValueOnce(new Error("mapping failed")).mockResolvedValue(undefined),
      getMappedRange: () => new Uint32Array([4, 1234, 0, 0]).buffer,
      unmap: vi.fn(),
      destroy: vi.fn(),
    };
    vi.spyOn(gpu, "createBuffer").mockReturnValue(staging as unknown as GPUBuffer);

    await expect(renderer.readVisibleCount()).rejects.toThrow("mapping failed");
    expect(staging.destroy).toHaveBeenCalledTimes(1);
    expect(await renderer.readVisibleCount()).toBe(1234);
    expect(staging.destroy).toHaveBeenCalledTimes(2);
  });

  it("sorts without cull inputs once frustum culling is disabled", () => {
    const r = makeRenderer();
    r.setFrustumCull(false);
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy.mock.calls[0]![7]).toBeUndefined();

    now += 1000;
    r.setFrustumCull(true);
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy).toHaveBeenCalledTimes(2);
    expect(sortSpy.mock.calls[1]![7]).toBeDefined();
  });

  it("re-sorts when only the field of view changes", () => {
    const r = makeRenderer();
    r.onCamera(camera, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    now += 1000;
    r.onCamera({ ...camera, fovY: Math.PI / 3 } as CameraState, "3d", 50, 800, 600);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy).toHaveBeenCalledTimes(2);
  });
});

describe("SplatRenderer interactive budget", () => {
  let now = 1000;
  beforeEach(() => {
    vi.useFakeTimers();
    sortSpy.mockClear();
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function make(budget: number) {
    const wake = vi.fn();
    const r = new SplatRenderer(device(), {} as GPUBindGroupLayout, {} as GPURenderPipeline, idleSorter, wake);
    r.upload(new Uint32Array(4 * splatStrideForDegree(0)), 0, GAUSSIAN_SPLAT_LAYOUT_VERSION);
    r.setGpuSort(true);
    r.setInteractiveBudget(budget);
    return { r, wake };
  }
  const at = (r: SplatRenderer, x: number): void =>
    r.onCamera({ ...camera, position: [x, -10, 5] } as CameraState, "3d", 50, 800, 600);
  const tauOf = (call: number): number => (sortSpy.mock.calls[call]![7] as { thinTau?: number }).thinTau ?? 0;

  it("does not thin without a budget", () => {
    const { r } = make(0);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    expect(tauOf(0)).toBe(0);
  });

  it("does not thin a cloud that already fits the budget", () => {
    const { r } = make(100);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    expect(tauOf(0)).toBe(0);
  });

  it("thins a moving camera over a cloud larger than the budget", () => {
    const { r } = make(2);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    expect(tauOf(0)).toBeGreaterThan(0);
  });

  it("raises the threshold from the visible count measured after the sort", async () => {
    const { r } = make(2);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    await vi.advanceTimersByTimeAsync(0);

    now += 1000;
    at(r, 1);
    r.sortGpu({} as GPUCommandEncoder);
    expect(tauOf(1)).toBeGreaterThan(tauOf(0));
  });

  it("should keep only one feedback task and ignore an older moving view", async () => {
    const { r } = make(2);
    r.setInteractiveHold(true);
    let finishReadback!: (count: number) => void;
    const readback = new Promise<number>((resolve) => { finishReadback = resolve; });
    const read = vi.spyOn(r, "readVisibleCount").mockReturnValueOnce(readback).mockResolvedValue(2);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    await vi.advanceTimersByTimeAsync(0);
    now += 1000;
    at(r, 1);
    r.sortGpu({} as GPUCommandEncoder);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    finishReadback(1234);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    now += 1000;
    at(r, 2);
    r.sortGpu({} as GPUCommandEncoder);
    expect(tauOf(2)).toBe(tauOf(0));
  });

  it("should not read a scheduled budget result after the scene is cleared", async () => {
    const { r, wake } = make(2);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    const read = vi.spyOn(r, "readVisibleCount");
    r.clear();
    wake.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it("re-sorts at full quality once the camera has settled", async () => {
    const { r, wake } = make(2);
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    wake.mockClear();

    await vi.advanceTimersByTimeAsync(1000);
    expect(wake).toHaveBeenCalled();

    now += 1000;
    at(r, 0);
    r.sortGpu({} as GPUCommandEncoder);
    expect(sortSpy).toHaveBeenCalledTimes(2);
    expect(tauOf(1)).toBe(0);
  });

  describe("interactive hold (animation under a still camera)", () => {
    it("keeps the budgeted order after the camera settles instead of refining", async () => {
      const { r } = make(2);
      r.setInteractiveHold(true);
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      await vi.advanceTimersByTimeAsync(1000);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      const last = sortSpy.mock.calls.length - 1;
      expect(tauOf(last)).toBeGreaterThan(0);
    });

    it("re-sorts a still camera at the budget as soon as the hold starts", async () => {
      const { r } = make(2);
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      await vi.advanceTimersByTimeAsync(1000);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      expect(tauOf(1)).toBe(0); // settled: full quality

      r.setInteractiveHold(true);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      expect(sortSpy).toHaveBeenCalledTimes(3);
      expect(tauOf(2)).toBeGreaterThan(0);
    });

    it("returns to full quality right away when the hold is released", async () => {
      const { r } = make(2);
      r.setInteractiveHold(true);
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      r.setInteractiveHold(false);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      expect(sortSpy).toHaveBeenCalledTimes(2);
      expect(tauOf(1)).toBe(0);
    });

    it("keeps correcting the threshold from the measured count while the camera is still", async () => {
      const { r } = make(2);
      r.setInteractiveHold(true);
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      await vi.advanceTimersByTimeAsync(0);

      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      expect(sortSpy).toHaveBeenCalledTimes(2);
      expect(tauOf(1)).toBeGreaterThan(tauOf(0));
    });

    it("does nothing for a cloud that fits the budget", () => {
      const { r, wake } = make(100);
      wake.mockClear();
      r.setInteractiveHold(true);
      expect(wake).not.toHaveBeenCalled();
    });
  });

  describe("settled budget (caps the full-quality frame of a huge cloud)", () => {
    async function settle(r: SplatRenderer): Promise<void> {
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      await vi.advanceTimersByTimeAsync(1000);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
    }

    it("thins a settled camera down to the settled budget instead of drawing everything", async () => {
      const { r } = make(2);
      r.setSettledBudget(3);
      await settle(r);
      expect(sortSpy).toHaveBeenCalledTimes(2);
      expect(tauOf(1)).toBeGreaterThan(0);
    });

    it("keeps full quality for a cloud that fits the settled budget", async () => {
      const { r } = make(2);
      r.setSettledBudget(10);
      await settle(r);
      expect(tauOf(1)).toBe(0);
    });

    it("keeps steering a still camera onto the settled budget from the measured count", async () => {
      const { r, wake } = make(2);
      r.setSettledBudget(3);
      await settle(r);
      wake.mockClear();
      await vi.advanceTimersByTimeAsync(0);
      expect(wake).toHaveBeenCalled();

      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      expect(sortSpy).toHaveBeenCalledTimes(3);
      expect(tauOf(2)).toBeGreaterThan(tauOf(1));
    });

    it("does not re-sort a settled view whose camera has moved on", async () => {
      const { r, wake } = make(2);
      r.setSettledBudget(3);
      await settle(r);
      now += 1000;
      at(r, 5);
      r.sortGpu({} as GPUCommandEncoder);
      wake.mockClear();
      await vi.advanceTimersByTimeAsync(0);

      now += 1000;
      at(r, 5);
      expect(r.sortGpu({} as GPUCommandEncoder)).toBe(true);
      expect(sortSpy).toHaveBeenCalledTimes(3);
    });

    it("applies to the full-quality sort that follows a released hold", () => {
      const { r } = make(2);
      r.setSettledBudget(3);
      r.setInteractiveHold(true);
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);

      r.setInteractiveHold(false);
      now += 1000;
      at(r, 0);
      r.sortGpu({} as GPUCommandEncoder);
      expect(sortSpy).toHaveBeenCalledTimes(2);
      expect(tauOf(1)).toBeGreaterThan(0);
    });
  });
});
