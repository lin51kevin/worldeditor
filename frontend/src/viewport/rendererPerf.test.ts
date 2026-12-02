import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerfOverlayController } from './rendererPerf';

function makeDevice(timestamps = true) {
  const querySet = { destroy: vi.fn() };
  const device = {
    features: new Set(timestamps ? ['timestamp-query'] : []),
    createQuerySet: vi.fn(() => querySet),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
  } as unknown as GPUDevice;
  return { device, querySet };
}

const overlayRoot = () => document.getElementById('we-perf-overlay');

describe('PerfOverlayController', () => {
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should stay idle until the switch is on and a device is attached', () => {
    const controller = new PerfOverlayController();

    controller.attach(makeDevice().device, canvas);
    expect(controller.frameProfiler).toBeNull();
    expect(overlayRoot()).toBeNull();

    controller.setEnabled(true);
    expect(controller.frameProfiler).not.toBeNull();
    expect(overlayRoot()).not.toBeNull();
  });

  it('should honour a switch turned on before the device exists', () => {
    const controller = new PerfOverlayController();

    controller.setEnabled(true);
    expect(controller.enabled).toBe(true);
    expect(controller.frameProfiler).toBeNull();

    controller.attach(makeDevice().device, canvas);
    expect(controller.frameProfiler).not.toBeNull();
    expect(overlayRoot()).not.toBeNull();
  });

  it('should tear everything down when switched off', () => {
    const { device, querySet } = makeDevice();
    const controller = new PerfOverlayController();
    controller.attach(device, canvas);
    controller.setEnabled(true);

    controller.setEnabled(false);

    expect(controller.enabled).toBe(false);
    expect(controller.frameProfiler).toBeNull();
    expect(overlayRoot()).toBeNull();
    expect(querySet.destroy).toHaveBeenCalledTimes(1);
  });

  it('should remember the switch when the device is lost', () => {
    const controller = new PerfOverlayController();
    controller.attach(makeDevice().device, canvas);
    controller.setEnabled(true);

    controller.detach();
    expect(controller.enabled).toBe(true);
    expect(controller.frameProfiler).toBeNull();
    expect(overlayRoot()).toBeNull();

    controller.attach(makeDevice().device, canvas);
    expect(controller.frameProfiler).not.toBeNull();
    expect(overlayRoot()).not.toBeNull();
  });

  it('should rebuild the profiler for a new device', () => {
    const first = makeDevice();
    const controller = new PerfOverlayController();
    controller.setEnabled(true);
    controller.attach(first.device, canvas);
    const profiler = controller.frameProfiler;

    controller.attach(makeDevice().device, canvas);

    expect(controller.frameProfiler).not.toBe(profiler);
    expect(first.querySet.destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('#we-perf-overlay')).toHaveLength(1);
  });

  it('should give the overlay the language it was told, now or once it exists', () => {
    const controller = new PerfOverlayController();
    controller.setLocale('zh-CN');
    controller.attach(makeDevice().device, canvas);
    controller.setEnabled(true);
    expect(overlayRoot()?.dataset.locale).toBe('zh');

    controller.setLocale('en');
    expect(overlayRoot()?.dataset.locale).toBe('en');

    // a rebuilt overlay (new device) keeps it
    controller.attach(makeDevice().device, canvas);
    expect(overlayRoot()?.dataset.locale).toBe('en');
  });

  it('should hand the splat counts and the sort time to the overlay', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const splats = {
      loaded: () => ({ loaded: 5_000_000, total: 9_000_000 }),
      drawn: vi.fn(async () => 3_000_000),
      sortMs: () => 3.2,
    };
    const controller = new PerfOverlayController();
    controller.setLocale('zh');
    controller.attach(makeDevice().device, canvas, { splats });
    controller.setEnabled(true);

    frames.shift()?.(1000);

    expect(splats.drawn).toHaveBeenCalledTimes(1);
    const row = overlayRoot()?.querySelector<HTMLElement>('[data-row="points"]');
    expect(row?.style.display).toBe('flex');
    expect(row?.textContent).toContain('已加载 5.0M / 9.0M');
    expect(overlayRoot()?.querySelector('[data-row="sort"]')?.textContent).toContain('每次 3.20 ms');
  });

  it('should hand the GPU memory estimate to the overlay', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const MB = 1024 * 1024;
    const memory = { read: () => ({ bytes: 5 * MB, bufferBytes: MB, textureBytes: 4 * MB, buffers: 1, textures: 2 }) };
    const controller = new PerfOverlayController();
    controller.setLocale('zh');
    controller.attach(makeDevice().device, canvas, { memory });
    controller.setEnabled(true);

    frames.shift()?.(1000);

    const row = overlayRoot()?.querySelector<HTMLElement>('[data-row="memory"]');
    expect(row?.style.display).toBe('flex');
    expect(row?.textContent).toContain('估算 5.0 MB');
  });

  it('should rebuild the overlay when the sources change, so it never reads a stale one', () => {
    const { device } = makeDevice();
    const controller = new PerfOverlayController();
    controller.setEnabled(true);
    controller.attach(device, canvas, {});
    const profiler = controller.frameProfiler;

    controller.attach(device, canvas, { memory: { read: () => null } });

    expect(controller.frameProfiler).not.toBe(profiler);
    expect(document.querySelectorAll('#we-perf-overlay')).toHaveLength(1);
  });

  describe('long frames of the main thread', () => {
    class FakeObserver {
      static supportedEntryTypes: string[] = ['long-animation-frame'];
      static instances: FakeObserver[] = [];
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(readonly callback: (list: { getEntries(): unknown[] }) => void) {
        FakeObserver.instances.push(this);
      }
    }

    beforeEach(() => {
      FakeObserver.instances = [];
      FakeObserver.supportedEntryTypes = ['long-animation-frame'];
      vi.stubGlobal('PerformanceObserver', FakeObserver);
    });

    it('should watch the main thread while the overlay is on, and stop when it is off', () => {
      const controller = new PerfOverlayController();
      controller.attach(makeDevice().device, canvas);
      expect(FakeObserver.instances).toHaveLength(0);

      controller.setEnabled(true);
      expect(FakeObserver.instances).toHaveLength(1);
      expect(FakeObserver.instances[0]?.observe).toHaveBeenCalledWith({ type: 'long-animation-frame' });

      controller.setEnabled(false);
      expect(FakeObserver.instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    });

    it('should show the long frames it hears of', () => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      const controller = new PerfOverlayController();
      controller.setLocale('zh');
      controller.attach(makeDevice().device, canvas);
      controller.setEnabled(true);
      const entry = { startTime: 900, duration: 80, scripts: [] };
      FakeObserver.instances[0]?.callback({ getEntries: () => [entry] });

      frames.shift()?.(1000);

      const row = overlayRoot()?.querySelector<HTMLElement>('[data-row="stalls"]');
      expect(row?.style.display).toBe('flex');
      expect(row?.textContent).toContain('卡顿 1 次');
    });

    it('should leave the row out where the browser has no long animation frames', () => {
      FakeObserver.supportedEntryTypes = [];
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      const controller = new PerfOverlayController();
      controller.attach(makeDevice().device, canvas);
      controller.setEnabled(true);

      frames.shift()?.(1000);

      expect(FakeObserver.instances).toHaveLength(0);
      expect(overlayRoot()?.querySelector<HTMLElement>('[data-row="stalls"]')?.style.display).toBe('none');
    });
  });

  it('should be safe to dispose more than once', () => {
    const controller = new PerfOverlayController();
    controller.attach(makeDevice().device, canvas);
    controller.setEnabled(true);

    controller.dispose();
    controller.dispose();

    expect(controller.enabled).toBe(false);
    expect(controller.frameProfiler).toBeNull();
    expect(overlayRoot()).toBeNull();
  });
});
