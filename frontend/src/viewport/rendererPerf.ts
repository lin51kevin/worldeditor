/**
 * Owns the frame-timings overlay for a ViewportRenderer: the on/off switch, and the profiler and
 * overlay that exist only while it is on and the renderer has a device and a canvas. Kept apart
 * from renderer.ts to stay within the file-size budget.
 */
import { FrameProfiler } from './framePerf';
import type { GpuMemorySource } from './gpuMemory';
import { LongFrameMonitor } from './longFrames';
import { PerfOverlay, type SplatCountSource } from './perfOverlay';

/** What the overlay can ask the renderer about the scene and the device; each row waits for its source. */
export interface PerfSources {
  splats?: SplatCountSource;
  memory?: GpuMemorySource;
}

export class PerfOverlayController {
  private wanted = false;
  private locale: string | undefined;
  private device: GPUDevice | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private sources: PerfSources = {};
  private profiler: FrameProfiler | null = null;
  private stalls: LongFrameMonitor | null = null;
  private overlay: PerfOverlay | null = null;

  /** Whether the switch is on, even while there is no device to measure yet. */
  get enabled(): boolean {
    return this.wanted;
  }

  /** The profiler the frame function feeds, or `null` while the overlay is off. */
  get frameProfiler(): FrameProfiler | null {
    return this.profiler;
  }

  setEnabled(enabled: boolean): void {
    this.wanted = enabled;
    this.sync();
  }

  /** The host's language for the overlay's texts (`zh*` for Chinese, else English); the browser's when `undefined`. */
  setLocale(locale?: string): void {
    this.locale = locale;
    this.overlay?.setLocale(locale);
  }

  /**
   * Hand over the device and canvas once the renderer has them; a switch turned on earlier takes
   * effect now. `sources` is where the overlay asks about the scene's splats and the GPU memory.
   */
  attach(device: GPUDevice, canvas: HTMLCanvasElement, sources: PerfSources = {}): void {
    const changed =
      this.device !== device ||
      this.canvas !== canvas ||
      this.sources.splats !== sources.splats ||
      this.sources.memory !== sources.memory;
    // An overlay built on other sources would keep reading those.
    if (changed) this.teardown();
    this.device = device;
    this.canvas = canvas;
    this.sources = sources;
    this.sync();
  }

  /** The device is gone: stop measuring, but remember the switch. */
  detach(): void {
    this.teardown();
    this.device = null;
    this.canvas = null;
  }

  dispose(): void {
    this.wanted = false;
    this.detach();
  }

  private sync(): void {
    const { device, canvas } = this;
    if (this.wanted && device && canvas) {
      if (!this.profiler) {
        const profiler = new FrameProfiler(device);
        const stalls = new LongFrameMonitor();
        this.profiler = profiler;
        this.stalls = stalls;
        this.overlay = new PerfOverlay(
          canvas,
          {
            timings: profiler.timings,
            get version() {
              return profiler.version;
            },
            splats: this.sources.splats,
            memory: this.sources.memory,
            stalls,
          },
          this.locale,
        );
      }
    } else {
      this.teardown();
    }
  }

  private teardown(): void {
    this.overlay?.dispose();
    this.profiler?.dispose();
    this.stalls?.dispose();
    this.overlay = null;
    this.profiler = null;
    this.stalls = null;
  }
}
