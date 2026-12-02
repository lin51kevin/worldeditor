import { describe, expect, it, vi } from 'vitest';
import { LONG_FRAME_WINDOW_MS, LongFrameMonitor } from './longFrames';

interface ScriptEntry {
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  duration: number;
}
interface FrameEntry {
  startTime: number;
  duration: number;
  scripts: ScriptEntry[];
}

/** A stand-in for the browser's PerformanceObserver that lets a test deliver entries. */
class FakeObserver {
  static supportedEntryTypes: string[] = ['long-animation-frame', 'longtask'];
  static instances: FakeObserver[] = [];
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(private readonly callback: (list: { getEntries(): FrameEntry[] }) => void) {
    FakeObserver.instances.push(this);
  }
  deliver(...entries: FrameEntry[]): void {
    this.callback({ getEntries: () => entries });
  }
}

const frame = (startTime: number, duration: number, scripts: ScriptEntry[] = []): FrameEntry => ({
  startTime,
  duration,
  scripts,
});

function setup(now = { value: 0 }) {
  FakeObserver.instances = [];
  FakeObserver.supportedEntryTypes = ['long-animation-frame', 'longtask'];
  const monitor = new LongFrameMonitor({
    observer: FakeObserver as unknown as typeof PerformanceObserver,
    now: () => now.value,
  });
  return { monitor, now, observer: FakeObserver.instances[0] as FakeObserver | undefined };
}

describe('LongFrameMonitor', () => {
  it('should say nothing where the browser has no long animation frame entries', () => {
    FakeObserver.instances = [];
    FakeObserver.supportedEntryTypes = ['longtask', 'mark'];
    const monitor = new LongFrameMonitor({ observer: FakeObserver as unknown as typeof PerformanceObserver });

    expect(monitor.summary()).toBeNull();
    expect(FakeObserver.instances).toHaveLength(0);
  });

  it('should say nothing where there is no PerformanceObserver at all', () => {
    expect(new LongFrameMonitor({ observer: undefined, now: () => 0 }).summary()).toBeNull();
  });

  it('should watch long animation frames from now on, not the ones before it was switched on', () => {
    const { observer } = setup();

    expect(observer?.observe).toHaveBeenCalledTimes(1);
    expect(observer?.observe).toHaveBeenCalledWith({ type: 'long-animation-frame' });
  });

  it('should report no long frames until one arrives', () => {
    const { monitor } = setup();

    expect(monitor.summary()).toEqual({ count: 0, longestMs: 0, source: '' });
  });

  it('should count the long frames, give the longest and where its time went', () => {
    const { monitor, observer, now } = setup();
    now.value = 6000;
    observer?.deliver(
      frame(1000, 80),
      frame(2000, 265.4, [
        { invoker: 'FrameRequestCallback', sourceURL: 'http://localhost:5173/src/viewport/renderer.ts?t=17', sourceFunctionName: 'renderLoop', duration: 250 },
        { invoker: 'TimerHandler:setTimeout', sourceURL: 'http://localhost:5173/src/app.ts', duration: 5 },
      ]),
      frame(3000, 60),
    );

    expect(monitor.summary()).toEqual({ count: 3, longestMs: 265, source: 'renderLoop @ renderer.ts' });
  });

  it('should name the invoker when the script has no function name, and leave out a missing file', () => {
    const { monitor, observer } = setup();

    observer?.deliver(frame(0, 120, [{ invoker: 'FrameRequestCallback', sourceURL: 'http://localhost/probe', duration: 100 }]));
    expect(monitor.summary()?.source).toBe('FrameRequestCallback @ probe');

    observer?.deliver(frame(0, 300, [{ invoker: 'BUTTON#save.onclick', sourceURL: '', duration: 290 }]));
    expect(monitor.summary()?.source).toBe('BUTTON#save.onclick');
  });

  it('should leave the source empty for a long frame that ran no script', () => {
    const { monitor, observer } = setup();

    observer?.deliver(frame(0, 52));

    expect(monitor.summary()).toMatchObject({ count: 1, longestMs: 52, source: '' });
  });

  it('should cut a source that is too long to read', () => {
    const { monitor, observer } = setup();

    observer?.deliver(frame(0, 90, [{ sourceFunctionName: 'f'.repeat(100), duration: 90 }]));

    expect(monitor.summary()?.source.length).toBeLessThanOrEqual(48);
    expect(monitor.summary()?.source.endsWith('…')).toBe(true);
  });

  it('should forget frames that ended before the window', () => {
    const { monitor, observer, now } = setup();
    observer?.deliver(frame(1000, 100), frame(9000, 300));

    now.value = 1100 + LONG_FRAME_WINDOW_MS; // the first ended exactly a window ago
    expect(monitor.summary()?.count).toBe(2);

    now.value = 1100 + LONG_FRAME_WINDOW_MS + 1;
    expect(monitor.summary()).toMatchObject({ count: 1, longestMs: 300 });

    now.value = 9300 + LONG_FRAME_WINDOW_MS + 1;
    expect(monitor.summary()).toMatchObject({ count: 0, longestMs: 0, source: '' });
  });

  it('should stop watching and report nothing once disposed', () => {
    const { monitor, observer } = setup();

    monitor.dispose();
    monitor.dispose();

    expect(observer?.disconnect).toHaveBeenCalledTimes(1);
    expect(monitor.summary()).toBeNull();
  });

  it('should survive a browser that refuses to observe', () => {
    FakeObserver.instances = [];
    FakeObserver.supportedEntryTypes = ['long-animation-frame'];
    const refusing = class extends FakeObserver {
      override observe = vi.fn(() => {
        throw new TypeError('nope');
      });
    };
    const monitor = new LongFrameMonitor({ observer: refusing as unknown as typeof PerformanceObserver });

    expect(monitor.summary()).toBeNull();
  });
});
