import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameTimings } from './framePerf';
import type { GpuMemoryUsage } from './gpuMemory';
import type { LongFrameSummary } from './longFrames';
import {
  LEVEL_COLOR,
  PerfOverlay,
  buildOverlayView,
  formatBytes,
  formatCount,
  formatMs,
  gpuLevelOf,
  levelOf,
  resolveLocale,
  textFor,
} from './perfOverlay';

const zh = textFor('zh');
const en = textFor('en');

const timings = (over: Partial<FrameTimings> = {}): FrameTimings => ({
  interval: [],
  gpu: [],
  gpuCached: [],
  width: 1920,
  height: 1080,
  gpuSupported: true,
  ...over,
});
const steady = (ms: number, n = 60): number[] => Array<number>(n).fill(ms);
const FRAME_60 = 1000 / 60;

describe('formatMs', () => {
  it.each([
    [0.5, '0.50'],
    [9.994, '9.99'],
    [10, '10.0'],
    [16.66, '16.7'],
    [123.456, '123.5'],
  ])('should format %s ms as %s', (ms, text) => {
    expect(formatMs(ms)).toBe(text);
  });
});

describe('formatCount', () => {
  it.each([
    [0, '0'],
    [999, '999'],
    [1000, '1K'],
    [12_345, '12K'],
    [999_499, '999K'],
    [999_500, '1.0M'],
    [1_000_000, '1.0M'],
    [12_400_000, '12.4M'],
    [65_800_000, '65.8M'],
  ])('should format %s splats as %s', (count, text) => {
    expect(formatCount(count)).toBe(text);
  });
});

describe('formatBytes', () => {
  const MB = 1024 * 1024;
  const GB = MB * 1024;

  it.each([
    [0, '0 B'],
    [512, '512 B'],
    [1024, '1 KB'],
    [1536, '2 KB'],
    [5.5 * MB, '5.5 MB'],
    [99.94 * MB, '99.9 MB'],
    [99.96 * MB, '100 MB'],
    [812.6 * MB, '813 MB'],
    [999.4 * MB, '999 MB'],
    [999.5 * MB, '0.98 GB'],
    [1.5 * GB, '1.50 GB'],
    [12.4 * GB, '12.40 GB'],
  ])('should format %s bytes as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

describe('levelOf', () => {
  it.each([
    [144, 'good'],
    [60, 'good'],
    [55, 'good'],
    [54.9, 'warn'],
    [30, 'warn'],
    [29.9, 'bad'],
    [1, 'bad'],
  ])('should rate %s fps as %s', (fps, level) => {
    expect(levelOf(fps)).toBe(level);
  });
});

describe('gpuLevelOf', () => {
  it.each([
    [0, 'good'],
    [49, 'good'],
    [50, 'warn'],
    [84, 'warn'],
    [85, 'bad'],
    [100, 'bad'],
  ])('should rate a GPU busy %s%% of the time as %s', (pct, level) => {
    expect(gpuLevelOf(pct)).toBe(level);
  });
});

describe('resolveLocale', () => {
  it.each([
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['ZH-tw', 'zh'],
    ['en', 'en'],
    ['en-US', 'en'],
    ['fr', 'en'],
  ])('should show %s in the %s texts', (language, locale) => {
    expect(resolveLocale(language)).toBe(locale);
  });

  it('should follow the browser language when the host names none', () => {
    const language = vi.spyOn(navigator, 'language', 'get');

    language.mockReturnValue('zh-CN');
    expect(resolveLocale()).toBe('zh');
    language.mockReturnValue('en-US');
    expect(resolveLocale()).toBe('en');
  });
});

describe('buildOverlayView', () => {
  it('should call a steady 60 fps with the GPU hardly used a full frame rate', () => {
    const view = buildOverlayView(timings({ interval: steady(FRAME_60), gpu: steady(0.2) }), zh);

    expect(view.fps).toEqual({ text: '60.0  满帧', detail: '最低 60', level: 'good' });
    expect(view.gpu).toEqual({ text: '占用 1%  正常', detail: '每帧 0.20 ms', level: 'good' });
    expect(view.note).toBe('1920x1080');
  });

  it('should show how much of the time the GPU is busy, and call it full when it is nearly all of it', () => {
    // 40 ms between frames is 25 fps; the GPU needs 38 ms of each, so it is busy 95% of the time
    const view = buildOverlayView(timings({ interval: steady(40), gpu: steady(38) }), zh);

    expect(view.fps).toEqual({ text: '25.0  卡顿', detail: '最低 25', level: 'bad' });
    expect(view.gpu).toEqual({ text: '占用 95%  满载', detail: '每帧 38.0 ms', level: 'bad' });
  });

  describe('gpu load', () => {
    const gpuOf = (over: Partial<FrameTimings>, text = zh) => buildOverlayView(timings(over), text).gpu;

    it('should be the share of the time the GPU is busy: its time per frame times the frame rate', () => {
      // 40 fps with 20 ms of GPU in each frame: 800 ms of every second
      expect(gpuOf({ interval: steady(25), gpu: steady(20) })).toEqual({
        text: '占用 80%  偏高',
        detail: '每帧 20.0 ms',
        level: 'warn',
      });
      expect(gpuOf({ interval: steady(25), gpu: steady(20) }, en)).toEqual({
        text: 'load 80%  High',
        detail: '20.0 ms/frame',
        level: 'warn',
      });
    });

    it('should be the share of a 60 fps frame while the frame rate is 60', () => {
      expect(gpuOf({ interval: steady(FRAME_60), gpu: steady(8) }).text).toBe('占用 48%  正常');
    });

    it('should never pass 100%, however long a frame is', () => {
      // 38 ms at 40 fps would be 152% of the time: the GPU cannot be busy for more than all of it
      expect(gpuOf({ interval: steady(25), gpu: steady(38) }).text).toBe('占用 100%  满载');
    });

    it('should say below 1% for a GPU that is hardly used', () => {
      expect(gpuOf({ interval: steady(FRAME_60), gpu: steady(0.07) }).text).toBe('占用 <1%  正常');
    });

    it('should show a dash while the frame rate is not known, and still say what a frame takes', () => {
      expect(gpuOf({ gpu: steady(8) })).toEqual({ text: '-', detail: '每帧 8.00 ms', level: 'none' });
    });

    it('should take both averages over the latest second', () => {
      // 60 old frames that were slow, then 60 at 40 fps with 20 ms of GPU each
      const view = buildOverlayView(
        timings({ interval: [...steady(100), ...steady(25)], gpu: [...steady(5), ...steady(20)] }),
        zh,
      );

      expect(view.gpu.text).toBe('占用 80%  偏高');
    });

    it('should call it normal below 50%, high from 50% and full from 85%', () => {
      // at 60 fps the share is a time per frame over 16.7 ms
      const at = (ms: number) => gpuOf({ interval: steady(FRAME_60), gpu: steady(ms) });

      expect(at(8.2)).toMatchObject({ text: '占用 49%  正常', level: 'good' });
      expect(at(8.4)).toMatchObject({ text: '占用 50%  偏高', level: 'warn' });
      expect(at(14)).toMatchObject({ text: '占用 84%  偏高', level: 'warn' });
      expect(at(14.2)).toMatchObject({ text: '占用 85%  满载', level: 'bad' });
    });

    it('should rate the percent it shows, so a number is never in a state that it does not say', () => {
      // 49.8% shows as 50%, which is high
      expect(gpuOf({ interval: steady(FRAME_60), gpu: steady(8.3) })).toMatchObject({
        text: '占用 50%  偏高',
        level: 'warn',
      });
    });
  });

  it('should call a frame rate between 30 and 55 dropping', () => {
    const view = buildOverlayView(timings({ interval: steady(25) }), zh);

    expect(view.fps).toEqual({ text: '40.0  掉帧', detail: '最低 40', level: 'warn' });
  });

  it('should let one long stall pull the frame rate down and show it as the lowest', () => {
    // 59 frames at 60 fps and one that took 433 ms: 60 frames took 1.4 s
    const view = buildOverlayView(timings({ interval: [...steady(16.7, 59), 433] }), zh);

    // the lowest is the lowest bar of the graph: the last four frames took 483 ms
    expect(view.fps).toEqual({ text: '42.3  掉帧', detail: '最低 8', level: 'warn' });
  });

  it('should say "unsupported" for the GPU but still rate the frame rate', () => {
    const view = buildOverlayView(timings({ gpuSupported: false, interval: steady(20, 3) }), zh);

    expect(view).toEqual({
      fps: { text: '50.0  掉帧', detail: '最低 50', level: 'warn' },
      gpu: { text: '不支持计时', detail: '', level: 'none' },
      sort: null,
      memory: null,
      stalls: null,
      note: '1920x1080',
      cache: null,
      points: null,
      graph: { fps: [50, 50, 50] },
    });
  });

  it('should show a dash while the first GPU report is still pending', () => {
    expect(buildOverlayView(timings(), zh)).toEqual({
      fps: { text: '-', detail: '', level: 'none' },
      gpu: { text: '-', detail: '', level: 'none' },
      sort: null,
      memory: null,
      stalls: null,
      note: '1920x1080',
      cache: null,
      points: null,
      graph: null,
    });
  });

  it('should show dashes before the first frame', () => {
    const none = { text: '-', detail: '', level: 'none' };

    expect(buildOverlayView(timings({ width: 0, height: 0 }), zh)).toEqual({
      fps: none,
      gpu: none,
      sort: null,
      memory: null,
      stalls: null,
      note: null,
      cache: null,
      points: null,
      graph: null,
    });
  });

  it('should speak English with an English text table', () => {
    const view = buildOverlayView(timings({ interval: steady(FRAME_60), gpu: steady(8) }), en);

    expect(view.fps).toEqual({ text: '60.0  Smooth', detail: 'low 60', level: 'good' });
    expect(view.gpu).toEqual({ text: 'load 48%  Normal', detail: '8.00 ms/frame', level: 'good' });
    expect(buildOverlayView(timings({ interval: steady(40), gpu: steady(38) }), en).gpu.text).toBe('load 95%  Full');
    expect(buildOverlayView(timings({ gpuSupported: false }), en).gpu.text).toBe('unsupported');
  });

  it('should say how many splats are drawn and how many are loaded', () => {
    const splats = { loaded: 12_400_000, total: 0, drawn: 8_200_000 };

    expect(buildOverlayView(timings(), zh, splats).points).toEqual({
      text: '渲染 8.2M',
      detail: '已加载 12.4M',
      level: 'none',
    });
    expect(buildOverlayView(timings(), en, splats).points).toEqual({
      text: 'rendered 8.2M',
      detail: 'loaded 12.4M',
      level: 'none',
    });
  });

  it('should show how far a scene that is still loading has got', () => {
    const view = buildOverlayView(timings(), zh, { loaded: 5_100_000, total: 12_400_000, drawn: 3_000_000 });

    expect(view.points?.detail).toBe('已加载 5.1M / 12.4M');
    expect(buildOverlayView(timings(), zh, { loaded: 0, total: 5_000_000, drawn: null }).points).toEqual({
      text: '渲染 -',
      detail: '已加载 0 / 5.0M',
      level: 'none',
    });
  });

  it('should show a dash for the drawn count until it is known', () => {
    const view = buildOverlayView(timings(), zh, { loaded: 1_000_000, total: 0, drawn: null });

    expect(view.points).toEqual({ text: '渲染 -', detail: '已加载 1.0M', level: 'none' });
  });

  it('should leave the splat row out without splats', () => {
    expect(buildOverlayView(timings(), zh).points).toBeNull();
    expect(buildOverlayView(timings(), zh, null).points).toBeNull();
    expect(buildOverlayView(timings(), zh, { loaded: 0, total: 0, drawn: 0 }).points).toBeNull();
  });

  it('should rate the latest frames only', () => {
    // 60 old slow frames, then 60 steady ones: the verdicts follow the recent ones
    const view = buildOverlayView(
      timings({ interval: [...steady(50), ...steady(FRAME_60)], gpu: [...steady(40), ...steady(8)] }),
      zh,
    );

    expect(view.fps).toEqual({ text: '60.0  满帧', detail: '最低 60', level: 'good' });
    expect(view.gpu).toEqual({ text: '占用 48%  正常', detail: '每帧 8.00 ms', level: 'good' });
  });

  it('should plot each frame at the frame rate averaged over it and the three frames before it', () => {
    const fps = buildOverlayView(timings({ interval: [20, 20, 20, 20, 40, 40, 40, 40] }), zh).graph?.fps ?? [];

    // 50 fps until the slower frames come in one by one, 25 once the window holds nothing else
    const expected = [50, 50, 50, 50, 40, 100 / 3, 200 / 7, 25];
    expect(fps).toHaveLength(expected.length);
    expected.forEach((rate, i) => expect(fps[i]).toBeCloseTo(rate, 6));
  });

  it('should plot frames that come in uneven bursts at their average rate', () => {
    // a quick frame, then a slow one, over and over: 16.7 ms and 50 ms between frames is 30 fps on average
    const interval = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 100 / 6 : 50));

    const fps = buildOverlayView(timings({ interval }), zh).graph?.fps ?? [];

    fps.slice(3).forEach((rate) => expect(rate).toBeCloseTo(30, 6));
  });

  it('should spread one long stall over the four bars whose window holds it', () => {
    const interval = [...steady(20, 6), 380, ...steady(20, 6)];

    const fps = buildOverlayView(timings({ interval }), zh).graph?.fps ?? [];

    expect(fps[5]).toBeCloseTo(50, 6);
    fps.slice(6, 10).forEach((rate) => expect(rate).toBeCloseTo(4000 / 440, 6));
    expect(fps[10]).toBeCloseTo(50, 6);
  });

  it('should plot the whole window, not only the latest frames', () => {
    expect(buildOverlayView(timings({ interval: steady(20, 120) }), zh).graph?.fps).toHaveLength(120);
  });

  it('should plot frames that took no time as an unbounded frame rate', () => {
    expect(buildOverlayView(timings({ interval: [0, 0, 20] }), zh).graph?.fps).toEqual([
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      150,
    ]);
  });

  it('should give the share of frames that redrew the static layer when some reused its cache', () => {
    const gpu = steady(4, 10);
    const gpuCached = [...Array<boolean>(9).fill(true), false];

    const view = buildOverlayView(timings({ gpu, gpuCached }), zh);

    expect(view.cache).toEqual({ redraw: '重画 10%', cached: '沿用 90%' });
    expect(buildOverlayView(timings({ gpu, gpuCached }), en).cache).toEqual({
      redraw: 'redraw 10%',
      cached: 'cached 90%',
    });
  });

  it('should say nothing about the cache while no frame reused it', () => {
    const view = buildOverlayView(timings({ gpu: [4, 4], gpuCached: [false, false] }), zh);

    expect(view.cache).toBeNull();
  });

  it('should take the cache share over the latest frames only', () => {
    // 60 old cached frames, then 60 redraws
    const gpu = steady(4, 120);
    const gpuCached = [...Array<boolean>(60).fill(true), ...Array<boolean>(60).fill(false)];

    expect(buildOverlayView(timings({ gpu, gpuCached }), zh).cache).toBeNull();
  });

  describe('sort row', () => {
    const sortOf = (sortMs: number | null | undefined, text = zh) =>
      buildOverlayView(timings(), text, { loaded: 1_000_000, total: 0, drawn: 800_000, sortMs }).sort;

    it('should give the time of one sort, with no verdict', () => {
      expect(sortOf(3.2)).toEqual({ text: '每次 3.20 ms', detail: '', level: 'none' });
      expect(sortOf(20)).toEqual({ text: '每次 20.0 ms', detail: '', level: 'none' });
    });

    it('should speak English', () => {
      expect(sortOf(3.2, en)).toEqual({ text: '3.20 ms/sort', detail: '', level: 'none' });
    });

    it('should leave the row out when the sort is not timed or the scene has no splats', () => {
      expect(sortOf(null)).toBeNull();
      expect(sortOf(undefined)).toBeNull();
      expect(buildOverlayView(timings(), zh).sort).toBeNull();
    });
  });

  describe('memory row', () => {
    const MB = 1024 * 1024;
    const GB = MB * 1024;
    const usage = (bufferBytes: number, textureBytes: number): GpuMemoryUsage => ({
      bytes: bufferBytes + textureBytes,
      bufferBytes,
      textureBytes,
      buffers: 3,
      textures: 5,
    });
    const memoryOf = (value: GpuMemoryUsage | null | undefined, text = zh) =>
      buildOverlayView(timings(), text, null, { memory: value }).memory;

    it('should give the estimate and what it is made of, with no verdict', () => {
      expect(memoryOf(usage(Math.round(1.2 * GB), 100 * MB))).toEqual({
        text: '估算 1.30 GB',
        detail: '缓冲 1.20 GB · 纹理 100 MB',
        level: 'none',
      });
    });

    it('should speak English', () => {
      expect(memoryOf(usage(Math.round(1.2 * GB), 100 * MB), en)).toEqual({
        text: '~1.30 GB',
        detail: 'buffers 1.20 GB · textures 100 MB',
        level: 'none',
      });
    });

    it('should leave the row out without an estimate', () => {
      expect(memoryOf(null)).toBeNull();
      expect(memoryOf(undefined)).toBeNull();
    });
  });

  describe('stalls row', () => {
    const stallsRowOf = (summary: LongFrameSummary | null | undefined, text = zh) =>
      buildOverlayView(timings(), text, null, { stalls: summary }).stalls;

    it('should say there were none', () => {
      expect(stallsRowOf({ count: 0, longestMs: 0, source: '' })).toEqual({
        text: '无卡顿',
        detail: '',
        level: 'good',
      });
    });

    it('should count the long frames and name the worst one and where it came from', () => {
      expect(stallsRowOf({ count: 3, longestMs: 130, source: 'renderLoop @ renderer.ts' })).toEqual({
        text: '卡顿 3 次',
        detail: '最长 130 ms · renderLoop @ renderer.ts',
        level: 'warn',
      });
    });

    it('should call a worst frame of 200 ms or more bad', () => {
      expect(stallsRowOf({ count: 1, longestMs: 199, source: 'a' })?.level).toBe('warn');
      expect(stallsRowOf({ count: 1, longestMs: 200, source: 'a' })?.level).toBe('bad');
    });

    it('should say when the worst frame ran no script', () => {
      expect(stallsRowOf({ count: 1, longestMs: 52, source: '' })?.detail).toBe('最长 52 ms · 非脚本（布局/渲染）');
    });

    it('should speak English', () => {
      expect(stallsRowOf({ count: 1, longestMs: 130, source: 'f @ a.ts' }, en)).toEqual({
        text: '1 stall',
        detail: 'worst 130 ms · f @ a.ts',
        level: 'warn',
      });
      expect(stallsRowOf({ count: 3, longestMs: 130, source: '' }, en)?.text).toBe('3 stalls');
      expect(stallsRowOf({ count: 0, longestMs: 0, source: '' }, en)?.text).toBe('none');
    });

    it('should leave the row out where the browser cannot tell', () => {
      expect(stallsRowOf(null)).toBeNull();
      expect(stallsRowOf(undefined)).toBeNull();
    });
  });
});

describe('PerfOverlay', () => {
  let frames: FrameRequestCallback[];
  let now: number;
  let context: { fillStyle: string; fillRect: ReturnType<typeof vi.fn>; clearRect: ReturnType<typeof vi.fn> };

  const rect = (left: number, top: number, width: number, height: number): DOMRect => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  });
  const makeCanvas = () => {
    const canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(rect(100, 50, 400, 300));
    return canvas;
  };
  const makeSource = (over: Partial<FrameTimings> = {}) => ({ version: 1, timings: timings(over) });
  const root = () => document.getElementById('we-perf-overlay') as HTMLElement;
  type RowName = 'fps' | 'gpu' | 'sort' | 'points' | 'memory' | 'stalls';
  const row = (name: RowName) => root().querySelector<HTMLElement>(`[data-row="${name}"]`) as HTMLElement;
  const part = (name: RowName, piece: 'value' | 'detail') =>
    root().querySelector<HTMLElement>(`[data-row="${name}"] [data-part="${piece}"]`) as HTMLElement;
  const mark = (fps: 60 | 30) => root().querySelector<HTMLElement>(`[data-mark="${fps}"]`) as HTMLElement;
  const runFrame = () => frames.shift()?.(now);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** What the renderer offers about the scene's splats; `drawn` is the asynchronous GPU readback. */
  const splatSource = (
    drawn: () => Promise<number | null> = async () => 8_200_000,
    counts: { loaded: number; total: number } = { loaded: 12_400_000, total: 0 },
    sortMs: number | null = null,
  ) => ({ loaded: vi.fn(() => counts), drawn: vi.fn(drawn), sortMs: vi.fn(() => sortMs) });

  /** A 2D context that remembers every rectangle with the fill style it was drawn in. */
  function recordingContext() {
    const rects: Array<{ style: string; x: number; y: number; width: number; height: number }> = [];
    let style = '';
    const recording = {
      get fillStyle() {
        return style;
      },
      set fillStyle(value: string) {
        style = value;
      },
      clearRect: () => undefined,
      fillRect: (x: number, y: number, width: number, height: number) => rects.push({ style, x, y, width, height }),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      recording as unknown as CanvasRenderingContext2D,
    );
    return rects;
  }

  beforeEach(() => {
    frames = [];
    now = 0;
    context = { fillStyle: '', fillRect: vi.fn(), clearRect: vi.fn() };
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
  });
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should add a non-interactive overlay to the page and remove it on dispose', () => {
    const overlay = new PerfOverlay(makeCanvas(), makeSource());

    expect(root()).not.toBeNull();
    expect(root().style.pointerEvents).toBe('none');

    overlay.dispose();

    expect(root()).toBeNull();
    expect(cancelAnimationFrame).toHaveBeenCalled();
  });

  it('should keep the host page styles for canvases off its graph', () => {
    new PerfOverlay(makeCanvas(), makeSource(), 'zh');

    // a page rule like `canvas { margin: 40px; max-width: 100% }` would otherwise move and squeeze it
    const graph = root().querySelector('canvas') as HTMLCanvasElement;
    expect(graph.style.margin).toBe('0px');
    expect(graph.style.maxWidth).toBe('none');
  });

  it('should show each reading with its status from the profiler', () => {
    new PerfOverlay(makeCanvas(), makeSource({ interval: steady(FRAME_60), gpu: steady(8) }), 'zh');
    now = 1000;

    runFrame();

    expect(root().textContent).toContain('FPS');
    expect(root().textContent).toContain('GPU');
    expect(part('fps', 'value').textContent).toBe('60.0  满帧');
    expect(part('fps', 'value').dataset.level).toBe('good');
    expect(part('fps', 'detail').textContent).toBe('最低 60');
    expect(part('gpu', 'value').textContent).toBe('占用 48%  正常');
    expect(part('gpu', 'value').dataset.level).toBe('good');
    expect(part('gpu', 'detail').textContent).toBe('每帧 8.00 ms');
    expect(root().textContent).toContain('1920x1080');
    expect(context.fillRect).toHaveBeenCalled();
  });

  it('should have no CPU row', () => {
    new PerfOverlay(makeCanvas(), makeSource({ interval: steady(FRAME_60), gpu: steady(8) }), 'zh');
    now = 1000;

    runFrame();

    expect(root().textContent).not.toContain('CPU');
    expect(root().querySelector('[data-row="cpu"]')).toBeNull();
  });

  it('should flag both the frame rate and a GPU that is full', () => {
    new PerfOverlay(makeCanvas(), makeSource({ interval: steady(40), gpu: steady(38) }), 'zh');
    now = 1000;

    runFrame();

    expect(part('fps', 'value').dataset.level).toBe('bad');
    expect(part('gpu', 'value').dataset.level).toBe('bad');
  });

  it('should colour the titles orange and a value like its verdict, and leave the rest white', () => {
    // a probe turns a colour into the form the browser reports it in
    const colourOf = (colour: string) => {
      const probe = document.createElement('span');
      probe.style.color = colour;
      return probe.style.color;
    };
    new PerfOverlay(
      makeCanvas(),
      { ...makeSource({ interval: steady(FRAME_60), gpu: steady(5) }), splats: splatSource(undefined, undefined, 3.2) },
      'zh',
    );
    now = 1000;

    runFrame();

    const title = row('gpu').firstElementChild as HTMLElement;
    expect(title.style.color).toBe(colourOf('#fb923c'));
    expect(part('gpu', 'value').style.color).toBe(colourOf(LEVEL_COLOR.good));
    // a value without a verdict, and the text beside a value, are white
    expect(part('sort', 'value').style.color).toBe(colourOf('#fff'));
    expect(root().style.color).toBe(colourOf('#fff'));
    expect(part('gpu', 'detail').style.color).toBe('');
  });

  it('should say where 60 and 30 fps are on the graph', () => {
    new PerfOverlay(makeCanvas(), makeSource(), 'zh');

    // 60 fps is the top of the graph, 30 fps the middle
    expect(mark(60).textContent).toBe('60帧');
    expect(mark(60).style.top).toBe('0px');
    expect(mark(30).textContent).toBe('30帧');
    expect(mark(30).style.top).toBe('14px');
  });

  it('should draw a bar per frame, as tall as its frame rate and coloured like the verdict on it', () => {
    const rects = recordingContext();
    // 60, 40 and 20 fps once averaged over the frames so far: a full bar, two thirds and one third of the 40 px
    new PerfOverlay(makeCanvas(), makeSource({ interval: [1000 / 60, 100 / 3, 100] }), 'zh');
    now = 1000;

    runFrame();

    const bars = rects.filter((r) => r.width === 60);
    expect(bars.map((bar) => bar.height)).toEqual([40, 27, 13]);
    expect(bars.map((bar) => bar.y)).toEqual([0, 13, 27]);
    expect(bars.map((bar) => bar.style)).toEqual([LEVEL_COLOR.good, LEVEL_COLOR.warn, LEVEL_COLOR.bad]);
  });

  it('should cap a frame rate above 60 at the top and keep a very slow frame visible', () => {
    const rects = recordingContext();
    // 200 fps, then 5 ms and 4 s over two frames: a fifth of a frame per second
    new PerfOverlay(makeCanvas(), makeSource({ interval: [5, 4000] }), 'zh');
    now = 1000;

    runFrame();

    // a bar of no height would look like a missing sample
    expect(rects.filter((r) => r.width === 90).map((bar) => bar.height)).toEqual([40, 1]);
  });

  it('should draw the 60 fps line along the top and the 30 fps line through the middle', () => {
    const rects = recordingContext();
    new PerfOverlay(makeCanvas(), makeSource({ interval: [FRAME_60, 25, 50] }), 'zh');
    now = 1000;

    runFrame();

    // everything that spans the graph (the bars are narrower): the background and the two lines
    const spans = rects.filter((r) => r.width === 180);
    expect(spans.map(({ y, height }) => [y, height])).toEqual([
      [0, 40],
      [0, 1],
      [20, 1],
    ]);
  });

  it('should draw the lines before there is a frame, so the reference is there from the start', () => {
    const rects = recordingContext();
    new PerfOverlay(makeCanvas(), makeSource(), 'zh');
    now = 1000;

    runFrame();

    expect(rects.map(({ y, width, height }) => [width, y, height])).toEqual([
      [180, 0, 40],
      [180, 0, 1],
      [180, 20, 1],
    ]);
  });

  it('should clear the graph before each redraw so older bars do not show through the translucent background', () => {
    new PerfOverlay(makeCanvas(), makeSource({ gpu: [8, 8, 8] }), 'zh');
    now = 1000;

    runFrame();

    expect(context.clearRect).toHaveBeenCalledWith(0, 0, 180, 40);
    expect(context.clearRect.mock.invocationCallOrder[0]).toBeLessThan(
      context.fillRect.mock.invocationCallOrder[0] as number,
    );
  });

  it('should say how much of the latest second redrew the static layer or reused its cache', () => {
    const gpu = steady(4, 10);
    const gpuCached = [...Array<boolean>(9).fill(true), false];
    const source = makeSource({ gpu, gpuCached });
    new PerfOverlay(makeCanvas(), source, 'zh');
    now = 1000;

    runFrame();
    expect(root().textContent).toContain('重画 10%');
    expect(root().textContent).toContain('沿用 90%');

    source.timings.gpuCached = Array<boolean>(10).fill(false);
    source.version = 2;
    now = 1300;
    runFrame();
    expect(root().textContent).not.toContain('重画');
    expect(root().textContent).not.toContain('沿用');
  });

  it('should follow the language the host names, and switch when it changes', () => {
    const overlay = new PerfOverlay(makeCanvas(), makeSource({ interval: steady(FRAME_60), gpu: steady(8) }), 'zh');
    now = 1000;
    runFrame();
    expect(root().dataset.locale).toBe('zh');
    expect(part('fps', 'value').textContent).toBe('60.0  满帧');

    overlay.setLocale('en-US');
    now = 1010;
    runFrame();

    expect(root().dataset.locale).toBe('en');
    expect(part('fps', 'value').textContent).toBe('60.0  Smooth');
    expect(part('gpu', 'value').textContent).toBe('load 48%  Normal');
    expect(mark(60).textContent).toBe('60 fps');
  });

  it('should follow the browser language when the host names none', () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    new PerfOverlay(makeCanvas(), makeSource());

    expect(root().dataset.locale).toBe('zh');
  });

  it('should keep the splat row hidden for a scene without splats', () => {
    new PerfOverlay(makeCanvas(), makeSource(), 'zh');
    now = 1000;

    runFrame();

    expect(row('points').style.display).toBe('none');
  });

  it('should show the splat counts, the drawn one once its readback has landed', async () => {
    const splats = splatSource();
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats }, 'zh');
    now = 1000;

    runFrame();
    expect(row('points').style.display).toBe('flex');
    expect(row('points').textContent).toContain('点数');
    expect(part('points', 'value').textContent).toBe('渲染 -');
    expect(part('points', 'detail').textContent).toBe('已加载 12.4M');

    await flush();
    now = 1300;
    runFrame();
    expect(part('points', 'value').textContent).toBe('渲染 8.2M');
  });

  it('should follow the language in the splat row too', () => {
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats: splatSource() }, 'en');
    now = 1000;

    runFrame();

    expect(row('points').textContent).toContain('Splats');
    expect(part('points', 'detail').textContent).toBe('loaded 12.4M');
  });

  it('should not start another drawn-count readback while one is pending', () => {
    const splats = splatSource(() => new Promise(() => undefined));
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats }, 'zh');

    for (const at of [1000, 1300, 1600]) {
      now = at;
      runFrame();
    }

    expect(splats.drawn).toHaveBeenCalledTimes(1);
  });

  it('should ask for the drawn count again at the next text refresh once a readback has landed', async () => {
    const splats = splatSource();
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats }, 'zh');
    now = 1000;
    runFrame();
    await flush();

    // the text is not due yet: no readback
    now = 1100;
    runFrame();
    expect(splats.drawn).toHaveBeenCalledTimes(1);

    now = 1300;
    runFrame();
    expect(splats.drawn).toHaveBeenCalledTimes(2);
  });

  it('should keep the last drawn count when a readback has none', async () => {
    let next: number | null = 8_200_000;
    const splats = splatSource(async () => next);
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats }, 'zh');
    now = 1000;
    runFrame();
    await flush();
    now = 1300;
    runFrame();
    expect(part('points', 'value').textContent).toBe('渲染 8.2M');

    next = null;
    await flush();
    now = 1600;
    runFrame();
    await flush();
    now = 1900;
    runFrame();

    expect(part('points', 'value').textContent).toBe('渲染 8.2M');
  });

  it('should carry on after a readback fails', async () => {
    const readbacks = [Promise.reject(new Error('device lost')), Promise.resolve(5_000_000)];
    const splats = splatSource(() => readbacks.shift() ?? Promise.resolve(null));
    new PerfOverlay(makeCanvas(), { ...makeSource(), splats }, 'zh');
    now = 1000;
    runFrame();
    await flush();
    now = 1300;
    runFrame();
    await flush();
    now = 1600;

    runFrame();

    expect(part('points', 'value').textContent).toBe('渲染 5.0M');
  });

  it('should keep its frame loop going until it is disposed', () => {
    const overlay = new PerfOverlay(makeCanvas(), makeSource());
    now = 1000;

    runFrame();
    expect(frames).toHaveLength(1);

    overlay.dispose();
    runFrame();
    expect(frames).toHaveLength(0);
  });

  it('should redraw only when samples arrived and refresh the text every 250 ms', () => {
    const source = makeSource({ interval: steady(FRAME_60), gpu: [10, 10, 10] });
    new PerfOverlay(makeCanvas(), source, 'zh');
    now = 1000;
    runFrame();
    context.fillRect.mockClear();

    now = 1100;
    runFrame();
    expect(context.fillRect).not.toHaveBeenCalled();

    source.timings.gpu = [5, 5, 5];
    source.version = 2;
    now = 1200;
    runFrame();
    expect(context.fillRect).toHaveBeenCalled();
    expect(part('gpu', 'value').textContent).toBe('占用 60%  偏高');

    now = 1250;
    runFrame();
    expect(part('gpu', 'value').textContent).toBe('占用 30%  正常');
  });

  it('should sit at the bottom left of the canvas and hide while the canvas has no size', () => {
    const canvas = makeCanvas();
    const bounds = vi.spyOn(canvas, 'getBoundingClientRect');
    new PerfOverlay(canvas, makeSource({ gpu: [8] }), 'zh');
    now = 1000;

    runFrame();
    expect(root().style.display).toBe('block');
    expect(root().style.left).toBe('112px');
    expect(root().style.top).toBe('338px');

    bounds.mockReturnValue(rect(0, 0, 0, 0));
    now = 1300;
    runFrame();
    expect(root().style.display).toBe('none');
  });

  it('should cope with a canvas that has no 2D context', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    new PerfOverlay(makeCanvas(), makeSource({ interval: steady(FRAME_60), gpu: [8] }), 'zh');
    now = 1000;

    expect(() => runFrame()).not.toThrow();
    expect(part('gpu', 'value').textContent).toBe('占用 48%  正常');
  });

  describe('the rows that need a source', () => {
    const memoryUsage = {
      bytes: 1_395_864_371,
      bufferBytes: 1_288_490_189,
      textureBytes: 107_374_182,
      buffers: 9,
      textures: 40,
    };
    const stallSummary: LongFrameSummary = { count: 2, longestMs: 130, source: 'renderLoop @ renderer.ts' };

    it('should list the rows in the order they are read, hidden until they have something to show', () => {
      new PerfOverlay(makeCanvas(), makeSource(), 'zh');
      now = 1000;

      runFrame();

      const names = Array.from(root().querySelectorAll<HTMLElement>('[data-row]')).map((line) => line.dataset.row);
      expect(names).toEqual(['fps', 'gpu', 'sort', 'points', 'memory', 'stalls']);
      for (const name of ['sort', 'points', 'memory', 'stalls'] as const) {
        expect(row(name).style.display).toBe('none');
      }
    });

    it('should show how long one sort takes, once the scene has splats and the sort is timed', () => {
      new PerfOverlay(makeCanvas(), { ...makeSource(), splats: splatSource(undefined, undefined, 3.2) }, 'zh');
      now = 1000;

      runFrame();

      expect(row('sort').style.display).toBe('flex');
      expect(row('sort').textContent).toContain('排序');
      expect(part('sort', 'value').textContent).toBe('每次 3.20 ms');
      expect(part('sort', 'value').dataset.level).toBe('none');
      expect(part('sort', 'detail').textContent).toBe('');
    });

    it('should keep the sort row hidden while the sort is not timed', () => {
      new PerfOverlay(makeCanvas(), { ...makeSource(), splats: splatSource() }, 'zh');
      now = 1000;

      runFrame();

      expect(row('points').style.display).toBe('flex');
      expect(row('sort').style.display).toBe('none');
    });

    it('should show the GPU memory estimate', () => {
      const memory = { read: vi.fn(() => memoryUsage) };
      new PerfOverlay(makeCanvas(), { ...makeSource(), memory }, 'zh');
      now = 1000;

      runFrame();

      expect(row('memory').style.display).toBe('flex');
      expect(row('memory').textContent).toContain('显存');
      expect(part('memory', 'value').textContent).toBe('估算 1.30 GB');
      expect(part('memory', 'value').dataset.level).toBe('none');
      expect(part('memory', 'detail').textContent).toBe('缓冲 1.20 GB · 纹理 102 MB');
    });

    it('should show the long frames of the main thread', () => {
      const stalls = { summary: vi.fn(() => stallSummary) };
      new PerfOverlay(makeCanvas(), { ...makeSource(), stalls }, 'zh');
      now = 1000;

      runFrame();

      expect(row('stalls').textContent).toContain('主线程');
      expect(part('stalls', 'value').textContent).toBe('卡顿 2 次');
      expect(part('stalls', 'value').dataset.level).toBe('warn');
      expect(part('stalls', 'detail').textContent).toBe('最长 130 ms · renderLoop @ renderer.ts');
    });

    it('should leave the stalls row out where the browser cannot report them', () => {
      new PerfOverlay(makeCanvas(), { ...makeSource(), stalls: { summary: () => null } }, 'zh');
      now = 1000;

      runFrame();

      expect(row('stalls').style.display).toBe('none');
    });

    it('should explain nothing under the rows: only the graph with its two marks and the size', () => {
      const timing = { interval: steady(25), gpu: steady(5) };
      const source = {
        ...makeSource(timing),
        splats: splatSource(undefined, undefined, 3.2),
        memory: { read: () => memoryUsage },
        stalls: { summary: () => stallSummary },
      };
      const overlay = new PerfOverlay(makeCanvas(), source, 'zh');
      const besideTheRows = () =>
        Array.from(root().children as HTMLCollectionOf<HTMLElement>)
          .filter((child) => !child.dataset.row)
          .map((child) => child.textContent);
      now = 1000;
      runFrame();
      expect(besideTheRows()).toEqual(['60帧30帧', '1920x1080']);

      overlay.setLocale('en');
      now = 1010;
      runFrame();
      expect(besideTheRows()).toEqual(['60 fps30 fps', '1920x1080']);
    });

    it('should name the rows in the language the host names, and switch with it', () => {
      const timing = { interval: steady(25), gpu: steady(5) };
      const source = {
        ...makeSource(timing),
        splats: splatSource(undefined, undefined, 3.2),
        memory: { read: () => memoryUsage },
        stalls: { summary: () => stallSummary },
      };
      const overlay = new PerfOverlay(makeCanvas(), source, 'zh');
      now = 1000;
      runFrame();
      expect(row('sort').textContent).toContain('排序');
      expect(row('memory').textContent).toContain('显存');

      overlay.setLocale('en');
      now = 1010;
      runFrame();

      expect(row('sort').textContent).toContain('Sort');
      expect(row('memory').textContent).toContain('VRAM');
      expect(row('stalls').textContent).toContain('Stalls');
      expect(part('stalls', 'value').textContent).toBe('2 stalls');
    });
  });
});
