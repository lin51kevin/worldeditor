/**
 * Frame timings for the performance overlay: the interval and the GPU time of every drawn frame,
 * kept in a rolling window.
 *
 * GPU time is the span the frame's command encoder occupies on the GPU: from an empty marker
 * pass encoded ahead of everything else to the end of the frame's last render pass. Like the
 * span of a whole-frame query it includes any idle gap between passes. Results come back
 * asynchronously, so a GPU sample trails the frame it measures by a frame or so, and a frame is
 * left untimed when every readback slot is still busy.
 *
 * Adapted from the frame timings of PlayCanvas SuperSplat (MIT, (c) PlayCanvas Ltd.).
 */

/** Frames of history kept for the overlay graph; the numbers use only the latest part of it. */
export const FRAME_TIMING_WINDOW = 180;

/**
 * A gap between two drawn frames longer than this means the scene sat idle (or the tab was
 * hidden), not that a frame was slow, so it is left out of the frame intervals.
 */
export const FRAME_GAP_IDLE_MS = 1000;

/** Timestamps are in nanoseconds. */
const NS_PER_MS = 1e6;
/** Query set slots: the start stamp (marker pass) and the end stamp (last render pass). */
const STAMP_START = 0;
const STAMP_END = 1;
/** Frames whose readback can be in flight at once. */
const READBACK_SLOTS = 3;

/** Rolling window of per-frame timings; the arrays are live (oldest first) and must not be modified. */
export interface FrameTimings {
  /**
   * Time between the starts of consecutive drawn frames, in ms: how often the viewport really
   * draws. The first frame and the first one after an idle gap ({@link FRAME_GAP_IDLE_MS}) have none.
   */
  interval: number[];
  /** GPU span of each timed frame, in ms. */
  gpu: number[];
  /** Parallel to `gpu`: whether that frame reused the cached static layer instead of redrawing it. */
  gpuCached: boolean[];
  /** Render target size of the latest frame, in device pixels. */
  width: number;
  height: number;
  /** Whether the device can take GPU timestamps at all. */
  gpuSupported: boolean;
}

/**
 * Mean of the samples, or `null` when there is none. Zero counts; values that are not durations
 * (negative, not finite) are skipped.
 */
export function mean(values: readonly number[]): number | null {
  let sum = 0;
  let n = 0;
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) continue;
    sum += value;
    n++;
  }
  return n === 0 ? null : sum / n;
}

function push<T>(samples: T[], value: T): void {
  samples.push(value);
  if (samples.length > FRAME_TIMING_WINDOW) samples.shift();
}

/**
 * Measures the GPU span of a frame with timestamp queries. Inert where the device lacks
 * `timestamp-query`.
 *
 * `begin` claims a readback slot and stamps the start; the frame's last render pass takes
 * {@link endWrites} to stamp the end; `resolve` copies the stamps into the slot's buffer; `read`
 * maps it once the frame was submitted. The query set is shared by all frames: the queue runs
 * their commands in order, so each frame resolves its stamps before the next one overwrites them.
 */
export class GpuFrameTimer {
  private querySet: GPUQuerySet | null = null;
  private resolveBuffer: GPUBuffer | null = null;
  private readonly readbacks: { buffer: GPUBuffer; busy: boolean }[] = [];
  private disposed = false;

  constructor(device: GPUDevice) {
    if (!device.features?.has?.('timestamp-query') || typeof device.createQuerySet !== 'function') return;
    try {
      this.querySet = device.createQuerySet({ type: 'timestamp', count: 2 });
      this.resolveBuffer = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      for (let i = 0; i < READBACK_SLOTS; i++) {
        const buffer = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        this.readbacks.push({ buffer, busy: false });
      }
    } catch {
      this.dispose();
    }
  }

  get supported(): boolean {
    return this.querySet !== null;
  }

  /**
   * Claim a readback slot and stamp the start of the frame. Returns the slot, or -1 when this
   * frame cannot be timed (unsupported device, or every slot still has a read in flight).
   */
  begin(encoder: GPUCommandEncoder): number {
    const querySet = this.querySet;
    const slot = this.readbacks.findIndex((readback) => !readback.busy);
    if (!querySet || slot < 0) return -1;
    // An empty pass is enough to take a timestamp ahead of everything else the frame encodes.
    encoder.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: STAMP_START } }).end();
    const readback = this.readbacks[slot];
    if (readback) readback.busy = true;
    return slot;
  }

  /** Timestamp writes for the frame's last render pass: it stamps the end of the frame. */
  endWrites(): GPURenderPassTimestampWrites | undefined {
    return this.querySet ? { querySet: this.querySet, endOfPassWriteIndex: STAMP_END } : undefined;
  }

  /** Copy both stamps into the claimed slot's buffer. Encode it after the last render pass. */
  resolve(encoder: GPUCommandEncoder, slot: number): void {
    const readback = this.readbacks[slot];
    if (!this.querySet || !this.resolveBuffer || !readback) return;
    encoder.resolveQuerySet(this.querySet, 0, 2, this.resolveBuffer, 0);
    encoder.copyBufferToBuffer(this.resolveBuffer, 0, readback.buffer, 0, 16);
  }

  /** Read the span back once the frame was submitted, then free the slot. */
  read(slot: number, onSample: (ms: number) => void): void {
    const readback = this.readbacks[slot];
    if (!readback) return;
    const { buffer } = readback;
    void buffer
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        const stamps = new BigUint64Array(buffer.getMappedRange().slice(0));
        buffer.unmap();
        const ms = Number((stamps[1] ?? 0n) - (stamps[0] ?? 0n)) / NS_PER_MS;
        // An unwritten stamp reads as zero, which gives an empty or negative span.
        if (!this.disposed && ms > 0 && Number.isFinite(ms)) onSample(ms);
      })
      .catch(() => {
        // A lost device or a destroyed buffer: the frame just goes unmeasured.
      })
      .finally(() => {
        readback.busy = false;
      });
  }

  /** Give a claimed slot back without reading it (the frame never reached the GPU). */
  release(slot: number): void {
    const readback = this.readbacks[slot];
    if (readback) readback.busy = false;
  }

  dispose(): void {
    this.disposed = true;
    this.querySet?.destroy();
    this.resolveBuffer?.destroy();
    this.readbacks.forEach(({ buffer }) => buffer.destroy());
    this.querySet = null;
    this.resolveBuffer = null;
    this.readbacks.length = 0;
  }
}

/**
 * One frame being timed. The profiler can never break rendering: every GPU call is guarded, and
 * a frame that cannot be GPU-timed still counts as a drawn frame.
 */
export class FrameProbe {
  /** Readback slot claimed for this frame, or -1 when it is not GPU-timed. */
  private slot = -1;
  private endStamped = false;
  private resolved = false;
  private cached = false;
  private done = false;

  constructor(
    private readonly profiler: FrameProfiler,
    private readonly start: number,
  ) {}

  /** Say whether this frame reused the cached static layer (it then skips drawing that layer). */
  markCached(cached: boolean): void {
    this.cached = cached;
  }

  /** Call right after the frame's command encoder is created, before anything is encoded on it. */
  stampStart(encoder: GPUCommandEncoder): void {
    try {
      this.slot = this.profiler.timer.begin(encoder);
    } catch {
      this.slot = -1;
    }
  }

  /**
   * Timestamp writes to put on the frame's last render pass, or `undefined` when the frame is not
   * GPU-timed. Taking them is a promise that the pass is encoded.
   */
  endWrites(): GPURenderPassTimestampWrites | undefined {
    if (this.slot < 0) return undefined;
    this.endStamped = true;
    return this.profiler.timer.endWrites();
  }

  /** Call once the last pass is encoded, before the encoder is finished. */
  stampResolve(encoder: GPUCommandEncoder): void {
    if (this.slot < 0) return;
    // Resolving a stamp that no pass writes would invalidate the whole command buffer.
    if (!this.endStamped) {
      this.releaseSlot();
      return;
    }
    try {
      this.profiler.timer.resolve(encoder, this.slot);
      this.resolved = true;
    } catch {
      this.releaseSlot();
    }
  }

  /** Call after the frame was submitted: records it and starts reading its GPU span. */
  submitted(width: number, height: number): void {
    if (this.done) return;
    this.done = true;
    this.profiler.recordFrame(this.start, width, height);
    if (this.slot < 0) return;
    // The flag is read now: the GPU sample lands frames later, when this probe's state is history.
    const cached = this.cached;
    if (this.resolved) this.profiler.timer.read(this.slot, (ms) => this.profiler.recordGpu(ms, cached));
    else this.releaseSlot();
  }

  /** The frame never reached the GPU (submit failed, or encoding threw). */
  abandon(): void {
    if (this.done) return;
    this.done = true;
    this.releaseSlot();
  }

  private releaseSlot(): void {
    if (this.slot >= 0) this.profiler.timer.release(this.slot);
    this.slot = -1;
  }
}

/** Collects the interval and GPU time of every drawn frame into {@link FrameTimings}. */
export class FrameProfiler {
  readonly timings: FrameTimings;
  /** The GPU timer the probes use; not for callers. */
  readonly timer: GpuFrameTimer;
  private current: FrameProbe | null = null;
  /** Start of the latest submitted frame. */
  private lastStart: number | null = null;
  private samples = 0;

  constructor(device: GPUDevice) {
    this.timer = new GpuFrameTimer(device);
    this.timings = {
      interval: [],
      gpu: [],
      gpuCached: [],
      width: 0,
      height: 0,
      gpuSupported: this.timer.supported,
    };
  }

  /** Changes whenever a sample lands, so a viewer can tell whether anything is new. */
  get version(): number {
    return this.samples;
  }

  /** Start timing a frame that is going to be drawn. */
  startFrame(): FrameProbe {
    // A frame that threw while encoding never reached submit: take its slot back.
    this.current?.abandon();
    const probe = new FrameProbe(this, performance.now());
    this.current = probe;
    return probe;
  }

  /** @internal Called by the probe once its frame was submitted. */
  recordFrame(start: number, width: number, height: number): void {
    const { timings } = this;
    // Only a frame that follows another one closely says anything about how often the viewport draws.
    if (this.lastStart !== null && start - this.lastStart <= FRAME_GAP_IDLE_MS) {
      push(timings.interval, start - this.lastStart);
    }
    this.lastStart = start;
    timings.width = width;
    timings.height = height;
    this.samples++;
  }

  /** @internal Called by the probe when a GPU readback lands. */
  recordGpu(ms: number, cached: boolean): void {
    push(this.timings.gpu, ms);
    push(this.timings.gpuCached, cached);
    this.samples++;
  }

  dispose(): void {
    this.current?.abandon();
    this.current = null;
    this.timer.dispose();
  }
}
