import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRAME_GAP_IDLE_MS, FRAME_TIMING_WINDOW, FrameProfiler, GpuFrameTimer, mean } from './framePerf';

interface FakeBuffer {
  destroy: ReturnType<typeof vi.fn>;
  mapAsync: ReturnType<typeof vi.fn>;
  getMappedRange: ReturnType<typeof vi.fn>;
  unmap: ReturnType<typeof vi.fn>;
}

/** A device with timestamp queries; every readback reports `ticks` (begin, end) in nanoseconds. */
function makeDevice(options: { timestamps?: boolean; ticks?: [bigint, bigint]; failMap?: boolean } = {}) {
  const state = { ticks: options.ticks ?? ([0n, 0n] as [bigint, bigint]), failMap: options.failMap ?? false };
  const readbacks: FakeBuffer[] = [];
  const querySet = { destroy: vi.fn() };
  const resolveBuffer = { destroy: vi.fn() };
  const device = {
    features: new Set(options.timestamps === false ? [] : ['timestamp-query']),
    createQuerySet: vi.fn(() => querySet),
    createBuffer: vi.fn((descriptor: { usage: number }) => {
      if (!(descriptor.usage & GPUBufferUsage.MAP_READ)) return resolveBuffer;
      const buffer: FakeBuffer = {
        destroy: vi.fn(),
        mapAsync: vi.fn(async () => {
          if (state.failMap) throw new Error('device lost');
        }),
        getMappedRange: vi.fn(() => new BigUint64Array(state.ticks).buffer),
        unmap: vi.fn(),
      };
      readbacks.push(buffer);
      return buffer;
    }),
  } as unknown as GPUDevice;
  return { device, state, querySet, resolveBuffer, readbacks };
}

function makeEncoder() {
  const markerPass = { end: vi.fn() };
  return {
    beginComputePass: vi.fn((_descriptor?: GPUComputePassDescriptor) => markerPass),
    resolveQuerySet: vi.fn(),
    copyBufferToBuffer: vi.fn(),
    markerPass,
  };
}
const asEncoder = (encoder: ReturnType<typeof makeEncoder>) => encoder as unknown as GPUCommandEncoder;

let now = 0;
beforeEach(() => {
  now = 0;
  vi.stubGlobal('GPUMapMode', { READ: 1 });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mean', () => {
  it('should return null without a usable sample', () => {
    expect(mean([])).toBeNull();
    expect(mean([-1, Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
  });

  it('should average the samples', () => {
    expect(mean([1, 2, 3, 6])).toBe(3);
  });

  it('should count zero as a sample', () => {
    expect(mean([0, 0.3, 0])).toBeCloseTo(0.1, 10);
  });

  it('should skip values that are not durations and leave its input alone', () => {
    const values = [4, -1, Number.NaN, 6];

    expect(mean(values)).toBe(5);
    expect(values).toEqual([4, -1, Number.NaN, 6]);
  });
});

describe('GpuFrameTimer', () => {
  it('should stay inert without timestamp-query support', () => {
    const { device } = makeDevice({ timestamps: false });
    const timer = new GpuFrameTimer(device);
    const encoder = makeEncoder();

    expect(timer.supported).toBe(false);
    expect(timer.begin(asEncoder(encoder))).toBe(-1);
    expect(timer.endWrites()).toBeUndefined();
    expect(encoder.beginComputePass).not.toHaveBeenCalled();
    expect(device.createQuerySet).not.toHaveBeenCalled();
  });

  it('should stay inert on a device without feature information', () => {
    expect(new GpuFrameTimer({} as GPUDevice).supported).toBe(false);
  });

  it('should stamp the start of the frame with an empty compute pass', () => {
    const { device, querySet } = makeDevice();
    const timer = new GpuFrameTimer(device);
    const encoder = makeEncoder();

    const slot = timer.begin(asEncoder(encoder));

    expect(slot).toBe(0);
    expect(encoder.beginComputePass).toHaveBeenCalledWith({
      timestampWrites: { querySet, beginningOfPassWriteIndex: 0 },
    });
    expect(encoder.markerPass.end).toHaveBeenCalledTimes(1);
  });

  it('should hand out the end stamp for the last pass of the frame', () => {
    const { device, querySet } = makeDevice();

    expect(new GpuFrameTimer(device).endWrites()).toEqual({ querySet, endOfPassWriteIndex: 1 });
  });

  it('should resolve the stamps into the claimed readback buffer', () => {
    const { device, querySet, resolveBuffer, readbacks } = makeDevice();
    const timer = new GpuFrameTimer(device);
    const slot = timer.begin(asEncoder(makeEncoder()));
    const encoder = makeEncoder();

    timer.resolve(asEncoder(encoder), slot);

    expect(encoder.resolveQuerySet).toHaveBeenCalledWith(querySet, 0, 2, resolveBuffer, 0);
    expect(encoder.copyBufferToBuffer).toHaveBeenCalledWith(resolveBuffer, 0, readbacks[slot], 0, 16);
  });

  it('should do nothing when resolving a frame that was not stamped', () => {
    const timer = new GpuFrameTimer(makeDevice().device);
    const encoder = makeEncoder();

    timer.resolve(asEncoder(encoder), -1);

    expect(encoder.resolveQuerySet).not.toHaveBeenCalled();
  });

  it('should read the frame span in milliseconds', async () => {
    const timer = new GpuFrameTimer(makeDevice({ ticks: [1_000_000n, 5_500_000n] }).device);
    const slot = timer.begin(asEncoder(makeEncoder()));
    const onSample = vi.fn();

    timer.read(slot, onSample);

    await vi.waitFor(() => expect(onSample).toHaveBeenCalledWith(4.5));
  });

  it('should leave a frame untimed while every readback slot is busy', async () => {
    const timer = new GpuFrameTimer(makeDevice({ ticks: [0n, 2_000_000n] }).device);
    const slots = [0, 1, 2].map(() => timer.begin(asEncoder(makeEncoder())));

    expect(slots).toEqual([0, 1, 2]);
    expect(timer.begin(asEncoder(makeEncoder()))).toBe(-1);

    timer.read(0, vi.fn());
    await vi.waitFor(() => expect(timer.begin(asEncoder(makeEncoder()))).toBe(0));
  });

  it('should not claim a slot when the start stamp cannot be encoded', () => {
    const timer = new GpuFrameTimer(makeDevice().device);
    const broken = makeEncoder();
    broken.beginComputePass.mockImplementation(() => {
      throw new Error('encoder is finished');
    });

    expect(() => timer.begin(asEncoder(broken))).toThrow();
    expect(timer.begin(asEncoder(makeEncoder()))).toBe(0);
  });

  it('should free the slot and report nothing when mapping fails', async () => {
    const { device, state } = makeDevice();
    state.failMap = true;
    const timer = new GpuFrameTimer(device);
    const slot = timer.begin(asEncoder(makeEncoder()));
    const onSample = vi.fn();

    timer.read(slot, onSample);

    await vi.waitFor(() => expect(timer.begin(asEncoder(makeEncoder()))).toBe(slot));
    expect(onSample).not.toHaveBeenCalled();
  });

  it.each([
    ['an unwritten end stamp', [5n, 0n] as [bigint, bigint]],
    ['an empty read', [0n, 0n] as [bigint, bigint]],
  ])('should ignore %s', async (_name, ticks) => {
    const { device, readbacks } = makeDevice({ ticks });
    const timer = new GpuFrameTimer(device);
    const slot = timer.begin(asEncoder(makeEncoder()));
    const onSample = vi.fn();

    timer.read(slot, onSample);

    await vi.waitFor(() => expect(readbacks[slot]!.unmap).toHaveBeenCalled());
    expect(onSample).not.toHaveBeenCalled();
  });

  it('should give a claimed slot back on release', () => {
    const timer = new GpuFrameTimer(makeDevice().device);
    const slot = timer.begin(asEncoder(makeEncoder()));

    timer.release(slot);

    expect(timer.begin(asEncoder(makeEncoder()))).toBe(slot);
  });

  it('should destroy its GPU objects and ignore a read that finishes afterwards', async () => {
    const { device, querySet, resolveBuffer, readbacks } = makeDevice({ ticks: [0n, 2_000_000n] });
    const timer = new GpuFrameTimer(device);
    const slot = timer.begin(asEncoder(makeEncoder()));
    const onSample = vi.fn();

    timer.read(slot, onSample);
    timer.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onSample).not.toHaveBeenCalled();
    expect(querySet.destroy).toHaveBeenCalledTimes(1);
    expect(resolveBuffer.destroy).toHaveBeenCalledTimes(1);
    expect(readbacks).toHaveLength(3);
    readbacks.forEach((buffer) => expect(buffer.destroy).toHaveBeenCalledTimes(1));
    expect(timer.begin(asEncoder(makeEncoder()))).toBe(-1);
  });
});

describe('FrameProfiler', () => {
  it('should report whether the device can take GPU timestamps', () => {
    expect(new FrameProfiler(makeDevice().device).timings.gpuSupported).toBe(true);
    expect(new FrameProfiler(makeDevice({ timestamps: false }).device).timings.gpuSupported).toBe(false);
  });

  it('should record the target size of a submitted frame', () => {
    const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);
    const probe = profiler.startFrame();

    probe.submitted(800, 600);

    expect([profiler.timings.width, profiler.timings.height]).toEqual([800, 600]);
    expect(profiler.version).toBe(1);
  });

  it('should stamp, resolve and read the GPU span of a frame', async () => {
    const { device, querySet } = makeDevice({ ticks: [0n, 3_000_000n] });
    const profiler = new FrameProfiler(device);
    const encoder = makeEncoder();
    const probe = profiler.startFrame();

    probe.stampStart(asEncoder(encoder));
    expect(probe.endWrites()).toEqual({ querySet, endOfPassWriteIndex: 1 });
    probe.stampResolve(asEncoder(encoder));
    probe.submitted(10, 10);

    expect(encoder.resolveQuerySet).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(profiler.timings.gpu).toEqual([3]));
  });

  describe('frame interval', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    function submitFrame(profiler: FrameProfiler, at: number) {
      now = at;
      profiler.startFrame().submitted(10, 10);
    }

    it('should record the time between consecutive submitted frames', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      [1000, 1016.5, 1033, 1050].forEach((at) => submitFrame(profiler, at));

      expect(profiler.timings.interval).toEqual([16.5, 16.5, 17]);
    });

    it('should record no interval for the first frame', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      submitFrame(profiler, 1000);

      expect(profiler.timings.interval).toEqual([]);
    });

    it('should take a long gap for the scene going idle rather than for a frame time', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      submitFrame(profiler, 1000);
      submitFrame(profiler, 1000 + FRAME_GAP_IDLE_MS + 1);
      submitFrame(profiler, 1000 + FRAME_GAP_IDLE_MS + 17);

      expect(profiler.timings.interval).toEqual([16]);
    });

    it('should still record a slow frame up to the idle limit', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      submitFrame(profiler, 1000);
      submitFrame(profiler, 1000 + FRAME_GAP_IDLE_MS);

      expect(profiler.timings.interval).toEqual([FRAME_GAP_IDLE_MS]);
    });

    it('should leave an abandoned frame out of the intervals', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      submitFrame(profiler, 1000);
      now = 1010;
      profiler.startFrame().abandon();
      submitFrame(profiler, 1033);

      expect(profiler.timings.interval).toEqual([33]);
    });

    it('should keep the interval window as long as the others', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      for (let i = 0; i < FRAME_TIMING_WINDOW + 20; i++) submitFrame(profiler, 1000 + i * 10);

      expect(profiler.timings.interval).toHaveLength(FRAME_TIMING_WINDOW);
      expect(profiler.timings.interval.every((gap) => gap === 10)).toBe(true);
    });

    it('should bump the version once per submitted frame', () => {
      const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);

      submitFrame(profiler, 1000);
      submitFrame(profiler, 1016);

      expect(profiler.version).toBe(2);
    });

    it('should keep GPU samples and their cached flags in step through the window', async () => {
      const profiler = new FrameProfiler(makeDevice({ ticks: [0n, 2_000_000n] }).device);
      const total = FRAME_TIMING_WINDOW + 5;

      for (let i = 0; i < total; i++) {
        const probe = profiler.startFrame();
        const encoder = asEncoder(makeEncoder());
        probe.stampStart(encoder);
        probe.endWrites();
        probe.stampResolve(encoder);
        probe.markCached(i % 2 === 0);
        probe.submitted(1, 1);
        await flush();
      }

      const { gpu, gpuCached } = profiler.timings;
      expect(gpu).toHaveLength(FRAME_TIMING_WINDOW);
      expect(gpuCached).toHaveLength(FRAME_TIMING_WINDOW);
      expect(gpuCached[gpuCached.length - 1]).toBe((total - 1) % 2 === 0);
    });
  });

  it('should tag a GPU sample with whether its frame reused the static layer cache', async () => {
    const profiler = new FrameProfiler(makeDevice({ ticks: [0n, 2_000_000n] }).device);
    const run = (cached?: boolean) => {
      const probe = profiler.startFrame();
      const encoder = asEncoder(makeEncoder());
      probe.stampStart(encoder);
      probe.endWrites();
      probe.stampResolve(encoder);
      if (cached !== undefined) probe.markCached(cached);
      probe.submitted(1, 1);
    };

    run();
    run(true);
    run(false);

    await vi.waitFor(() => expect(profiler.timings.gpu).toHaveLength(3));
    expect(profiler.timings.gpuCached).toEqual([false, true, false]);
  });

  it('should not resolve stamps the last pass never wrote', () => {
    const profiler = new FrameProfiler(makeDevice().device);
    const encoder = makeEncoder();
    const probe = profiler.startFrame();

    probe.stampStart(asEncoder(encoder));
    probe.stampResolve(asEncoder(encoder));

    expect(encoder.resolveQuerySet).not.toHaveBeenCalled();
    expect(encoder.copyBufferToBuffer).not.toHaveBeenCalled();
    // the claimed slot went straight back
    expect([0, 1, 2].map(() => profiler.timer.begin(asEncoder(makeEncoder())))).toEqual([0, 1, 2]);
  });

  it('should hand out no end stamp for a frame without a start stamp', () => {
    const profiler = new FrameProfiler(makeDevice({ timestamps: false }).device);
    const encoder = makeEncoder();
    const probe = profiler.startFrame();

    probe.stampStart(asEncoder(encoder));

    expect(encoder.beginComputePass).not.toHaveBeenCalled();
    expect(probe.endWrites()).toBeUndefined();
  });

  it('should drop an abandoned frame and free its slot', () => {
    const profiler = new FrameProfiler(makeDevice().device);
    const probe = profiler.startFrame();
    probe.stampStart(asEncoder(makeEncoder()));

    probe.abandon();
    probe.submitted(1, 1);

    expect(profiler.version).toBe(0);
    expect([0, 1, 2].map(() => profiler.timer.begin(asEncoder(makeEncoder())))).toEqual([0, 1, 2]);
  });

  it('should abandon a frame that never reached submit once the next one starts', () => {
    const profiler = new FrameProfiler(makeDevice().device);
    profiler.startFrame().stampStart(asEncoder(makeEncoder()));

    profiler.startFrame();

    expect([0, 1, 2].map(() => profiler.timer.begin(asEncoder(makeEncoder())))).toEqual([0, 1, 2]);
  });

  it('should never throw into the render loop', () => {
    const profiler = new FrameProfiler(makeDevice().device);
    const broken = makeEncoder();
    broken.beginComputePass.mockImplementation(() => {
      throw new Error('encoder is finished');
    });
    const probe = profiler.startFrame();

    expect(() => probe.stampStart(asEncoder(broken))).not.toThrow();
    expect(probe.endWrites()).toBeUndefined();
    expect(() => probe.stampResolve(asEncoder(broken))).not.toThrow();
    probe.submitted(4, 4);
    expect([profiler.timings.width, profiler.timings.height]).toEqual([4, 4]);
  });

  it('should release its GPU objects', () => {
    const { device, querySet, resolveBuffer, readbacks } = makeDevice();
    const profiler = new FrameProfiler(device);

    profiler.dispose();

    expect(querySet.destroy).toHaveBeenCalledTimes(1);
    expect(resolveBuffer.destroy).toHaveBeenCalledTimes(1);
    readbacks.forEach((buffer) => expect(buffer.destroy).toHaveBeenCalledTimes(1));
  });
});
