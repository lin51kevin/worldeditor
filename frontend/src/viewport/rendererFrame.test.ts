import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameProfiler } from './framePerf';
import { renderFrame, STATIC_LAYER_CACHE_MIN_SPLATS, type RendererFrameInternals } from './rendererFrame';

function fakeTexture(width = 800, height = 600) {
  return { width, height, createView: vi.fn(() => ({})), destroy: vi.fn() };
}

function makeRenderer(options: { cache?: boolean; splats?: number } = {}) {
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    draw: vi.fn(),
    end: vi.fn(),
  };
  const encoder = {
    beginRenderPass: vi.fn((_descriptor: GPURenderPassDescriptor) => pass),
    beginComputePass: vi.fn(() => ({ end: vi.fn() })),
    copyTextureToTexture: vi.fn(),
    resolveQuerySet: vi.fn(),
    copyBufferToBuffer: vi.fn(),
    finish: vi.fn(() => ({})),
  };
  const scene = {
    hasContent: true,
    count: options.splats ?? STATIC_LAYER_CACHE_MIN_SPLATS,
    uploading: false,
    orderRevision: 0,
    onCamera: vi.fn(),
    sortGpu: vi.fn(),
    draw: vi.fn(),
    drawDepthOnly: vi.fn(),
  };
  const actors = { hasContent: true, onCamera: vi.fn(), draw: vi.fn() };
  const viewProj = new Float32Array(16).fill(1);
  const r = {
    deviceLost: false,
    disposed: false,
    context: { getCurrentTexture: () => fakeTexture() },
    device: {
      createCommandEncoder: () => encoder,
      createTexture: vi.fn(() => fakeTexture()),
      queue: { submit: vi.fn(), writeBuffer: vi.fn() },
    },
    cameraController: {
      state: { position: [0, 0, 0] },
      isViewDirty: false,
      computeViewProj: () => viewProj,
      dimension: '3d',
      getMetersPerPixel: () => 1,
      currentGridSpacing: 1,
      getGridFadeDistance: () => 100,
    },
    gridUniformData: new Float32Array(26),
    basicUniformData: new Float32Array(32),
    laneRibbonUniformData: new Float32Array(20),
    gridColor: [1, 1, 1],
    msaaTexture: null,
    depthTexture: fakeTexture(),
    clearColor: { r: 0, g: 0, b: 0, a: 0 },
    showGrid: false,
    showAxis: false,
    pointCloudMeshes: [],
    actorPointCloudMeshes: [],
    groundMesh: null,
    egoMesh: null,
    splatRenderer: scene,
    actorSplatRenderer: null,
    actorSplatInstancer: actors,
    meshes: [],
    junctionMeshes: [],
    hoverMeshes: [],
    linkHighlightMeshes: [],
    highlightMeshes: [],
    overlayMeshes: [],
    laneLineMeshes: [],
    laneRibbonMeshes: [],
    pathMeshes: [],
    actorMeshes: [],
    actorOverlayMeshes: [],
    spriteRenderer: null,
    markerRenderer: { curveMeshes: [], markerMeshes: [] },
    overlayRenderers: [],
    overlayCanvas: null,
    width: 800,
    height: 600,
    pixelRatio: 1,
    staticSceneVisible: true,
    sceneSplatsVisible: true,
    format: 'bgra8unorm',
    staticRevision: 0,
    staticLayerCacheEnabled: options.cache ?? true,
    staticLayerCache: null,
    markSceneDirty: vi.fn(),
  };
  return { r: r as unknown as RendererFrameInternals, raw: r, scene, actors, encoder, viewProj };
}

describe('renderFrame static layer cache', () => {
  it('should draw the scene once and then only copy it while nothing static changes', () => {
    const { r, scene, actors, encoder } = makeRenderer();

    renderFrame(r);
    renderFrame(r);
    renderFrame(r);

    expect(scene.draw).toHaveBeenCalledTimes(1);
    expect(scene.drawDepthOnly).toHaveBeenCalledTimes(1);
    expect(actors.draw).toHaveBeenCalledTimes(3);
    expect(encoder.copyTextureToTexture).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['a static change', (f: ReturnType<typeof makeRenderer>) => { f.raw.staticRevision++; }],
    ['a new sort', (f: ReturnType<typeof makeRenderer>) => { f.scene.orderRevision++; }],
    ['a camera move', (f: ReturnType<typeof makeRenderer>) => { f.viewProj[3] = 2; }],
    ['a clear colour change', (f: ReturnType<typeof makeRenderer>) => { f.raw.clearColor = { r: 1, g: 0, b: 0, a: 1 }; }],
  ])('should redraw the scene after %s', (_name, change) => {
    const f = makeRenderer();

    renderFrame(f.r);
    change(f);
    renderFrame(f.r);

    expect(f.scene.draw).toHaveBeenCalledTimes(2);
  });

  it('should draw everything every frame when the cache is off', () => {
    const { r, scene, encoder } = makeRenderer({ cache: false });

    renderFrame(r);
    renderFrame(r);

    expect(scene.draw).toHaveBeenCalledTimes(2);
    expect(encoder.copyTextureToTexture).not.toHaveBeenCalled();
  });

  it('should not cache a scene too small to pay off', () => {
    const { r, scene } = makeRenderer({ splats: STATIC_LAYER_CACHE_MIN_SPLATS - 1 });

    renderFrame(r);
    renderFrame(r);

    expect(scene.draw).toHaveBeenCalledTimes(2);
    expect(r.staticLayerCache).toBeNull();
  });

  it('should not cache while actor point clouds sit inside the static layer', () => {
    const f = makeRenderer();
    f.raw.actorPointCloudMeshes = [{ vertexBuffer: {}, vertexCount: 3 }] as never;
    f.raw.pointCloudPipeline = {} as never;

    renderFrame(f.r);
    renderFrame(f.r);

    expect(f.scene.draw).toHaveBeenCalledTimes(2);
  });

  it('should release the cache once caching stops applying', () => {
    const f = makeRenderer();
    renderFrame(f.r);
    const cache = f.r.staticLayerCache!;

    f.raw.sceneSplatsVisible = false;
    renderFrame(f.r);

    expect(f.r.staticLayerCache).toBeNull();
    expect(cache.color.destroy).toHaveBeenCalled();
    expect(cache.depth.destroy).toHaveBeenCalled();
  });
});

describe('renderFrame GPU backpressure', () => {
  afterEach(() => vi.restoreAllMocks());

  it('should limit unfinished frames and render the latest requested view', async () => {
    const fixture = makeRenderer();
    const completions: Array<() => void> = [];
    const callbacks: FrameRequestCallback[] = [];
    Object.assign(fixture.raw.device.queue, {
      onSubmittedWorkDone: vi.fn(() => new Promise<void>((resolve) => completions.push(resolve))),
    });
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      callbacks.push(callback);
      return callbacks.length;
    });

    renderFrame(fixture.r);
    renderFrame(fixture.r);
    fixture.viewProj[0] = 3;
    renderFrame(fixture.r);
    renderFrame(fixture.r);
    expect(fixture.raw.device.queue.submit).toHaveBeenCalledTimes(2);

    fixture.r.cameraController.isViewDirty = false;
    fixture.r.sceneDirty = false;

    completions[0]!();
    await Promise.resolve();
    expect(callbacks).toHaveLength(1);
    callbacks[0]!(0);
    expect(fixture.raw.device.queue.submit).toHaveBeenCalledTimes(3);
    expect(fixture.r.staticLayerCache?.viewProj[0]).toBe(3);
    expect(fixture.r.cameraController.isViewDirty).toBe(true);
  });

  it('should not replay a deferred frame after disposal', async () => {
    const fixture = makeRenderer();
    let complete!: () => void;
    Object.assign(fixture.raw.device.queue, {
      onSubmittedWorkDone: () => new Promise<void>((resolve) => { complete = resolve; }),
    });
    const schedule = vi.spyOn(globalThis, 'requestAnimationFrame');
    renderFrame(fixture.r);
    renderFrame(fixture.r);
    renderFrame(fixture.r);
    fixture.r.disposed = true;
    complete();
    await Promise.resolve();
    expect(fixture.raw.device.queue.submit).toHaveBeenCalledTimes(2);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('should not sort or update the camera of hidden scene splats', () => {
    const fixture = makeRenderer();
    fixture.raw.sceneSplatsVisible = false;
    renderFrame(fixture.r);
    expect(fixture.scene.onCamera).not.toHaveBeenCalled();
    expect(fixture.scene.sortGpu).not.toHaveBeenCalled();
    expect(fixture.actors.draw).toHaveBeenCalled();
  });
});

/** A device that takes GPU timestamps; every readback reports `ticks` (begin, end) in nanoseconds. */
function timestampDevice(ticks: [bigint, bigint] = [0n, 2_000_000n]) {
  return {
    features: new Set(['timestamp-query']),
    createQuerySet: vi.fn(() => ({ destroy: vi.fn() })),
    createBuffer: vi.fn(() => ({
      destroy: vi.fn(),
      mapAsync: vi.fn(async () => undefined),
      getMappedRange: () => new BigUint64Array(ticks).buffer,
      unmap: vi.fn(),
    })),
  } as unknown as GPUDevice;
}

function withProfiler(fixture: ReturnType<typeof makeRenderer>) {
  const profiler = new FrameProfiler(timestampDevice());
  Object.assign(fixture.raw, { perf: { frameProfiler: profiler } });
  return profiler;
}

const passDescriptors = (fixture: ReturnType<typeof makeRenderer>) =>
  fixture.encoder.beginRenderPass.mock.calls.map(([descriptor]) => descriptor);
const callOrder = (mock: { mock: { invocationCallOrder: number[] } }, index = 0) =>
  mock.mock.invocationCallOrder[index]!;

describe('renderFrame frame timings', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUMapMode', { READ: 1 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should stamp the frame start ahead of everything else it encodes', () => {
    const f = makeRenderer();
    withProfiler(f);

    renderFrame(f.r);

    expect(f.encoder.beginComputePass).toHaveBeenCalledTimes(1);
    expect(callOrder(f.encoder.beginComputePass)).toBeLessThan(callOrder(f.scene.sortGpu));
  });

  it('should stamp the end on the last pass of a frame drawn over the static layer cache', () => {
    const f = makeRenderer();
    withProfiler(f);

    renderFrame(f.r);
    const [staticPass, dynamicPass] = passDescriptors(f);
    expect(passDescriptors(f)).toHaveLength(2);
    expect(staticPass!.timestampWrites).toBeUndefined();
    expect(dynamicPass!.timestampWrites).toEqual({ querySet: expect.anything(), endOfPassWriteIndex: 1 });

    // the cache is fresh now: the only pass left is the dynamic one, and it still carries the stamp
    renderFrame(f.r);
    const passes = passDescriptors(f);
    expect(passes).toHaveLength(3);
    expect(passes[2]!.timestampWrites).toEqual({ querySet: expect.anything(), endOfPassWriteIndex: 1 });
  });

  it('should stamp the end on the only pass of a frame drawn without the cache', () => {
    const f = makeRenderer({ cache: false });
    withProfiler(f);

    renderFrame(f.r);

    const passes = passDescriptors(f);
    expect(passes).toHaveLength(1);
    expect(passes[0]!.timestampWrites).toEqual({ querySet: expect.anything(), endOfPassWriteIndex: 1 });
  });

  it('should resolve after the last pass and read the frame back once submitted', async () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);

    renderFrame(f.r);

    expect(callOrder(f.encoder.resolveQuerySet)).toBeGreaterThan(callOrder(f.encoder.beginRenderPass));
    expect(callOrder(f.encoder.resolveQuerySet)).toBeLessThan(callOrder(f.encoder.finish));
    expect(f.encoder.copyBufferToBuffer).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(profiler.timings.gpu).toEqual([2]));
    expect([profiler.timings.width, profiler.timings.height]).toEqual([800, 600]);
  });

  it('should leave a frame untimed when its submit fails and keep timing the next one', async () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);
    f.raw.device.queue.submit.mockImplementationOnce(() => {
      throw new Error('swap chain mismatch');
    });

    renderFrame(f.r);
    expect(profiler.version).toBe(0);

    renderFrame(f.r);
    await vi.waitFor(() => expect(profiler.timings.gpu).toEqual([2]));
    expect([profiler.timings.width, profiler.timings.height]).toEqual([800, 600]);
  });

  it('should not time a frame that backpressure skips', () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);
    Object.assign(f.raw.device.queue, { onSubmittedWorkDone: vi.fn(() => new Promise<void>(() => undefined)) });

    renderFrame(f.r);
    renderFrame(f.r);
    renderFrame(f.r);

    expect(f.raw.device.queue.submit).toHaveBeenCalledTimes(2);
    expect(f.encoder.beginComputePass).toHaveBeenCalledTimes(2);
    expect(profiler.version).toBe(2);
  });

  it('should mark a frame that reused the static layer cache', async () => {
    const f = makeRenderer();
    const profiler = withProfiler(f);

    renderFrame(f.r);
    renderFrame(f.r);

    await vi.waitFor(() => expect(profiler.timings.gpu).toHaveLength(2));
    // the first frame drew the static layer, the second found the cache fresh
    expect(profiler.timings.gpuCached).toEqual([false, true]);
  });

  it('should never mark a frame drawn without the cache as cached', async () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);

    renderFrame(f.r);
    renderFrame(f.r);

    await vi.waitFor(() => expect(profiler.timings.gpu).toHaveLength(2));
    expect(profiler.timings.gpuCached).toEqual([false, false]);
  });

  it('should time the interval between the frames it submits', () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    renderFrame(f.r);
    now += 16;
    renderFrame(f.r);

    expect(profiler.timings.interval).toEqual([16]);
  });

  it('should leave a forced (snapshot capture) frame out of the timings', () => {
    const f = makeRenderer({ cache: false });
    const profiler = withProfiler(f);

    renderFrame(f.r, true);

    expect(f.encoder.beginComputePass).not.toHaveBeenCalled();
    expect(profiler.version).toBe(0);
    passDescriptors(f).forEach((descriptor) => expect(descriptor.timestampWrites).toBeUndefined());
  });

  it('should leave the encoder alone while no profiler is attached', () => {
    const f = makeRenderer();
    Object.assign(f.raw, { perf: { frameProfiler: null } });

    renderFrame(f.r);

    expect(f.encoder.beginComputePass).not.toHaveBeenCalled();
    expect(f.encoder.resolveQuerySet).not.toHaveBeenCalled();
    passDescriptors(f).forEach((descriptor) => expect(descriptor.timestampWrites).toBeUndefined());
  });
});
