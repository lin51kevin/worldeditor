/**
 * On-canvas frame-timings overlay. It shows measurements and nothing that explains them, and draws
 * no conclusion from them about what is slow. Where there is a reference to judge a reading by, it
 * comes with a verdict, coloured the same on the rows and on the graph:
 *
 * - FPS: how often the viewport really draws, rated full / dropping / stuttering against a full
 *   frame rate on a 60 Hz display.
 * - GPU: how much of the time the GPU is busy, the way a system monitor reads its utilization (at
 *   most 100%): its time in each drawn frame times the frames drawn per second. Rated normal /
 *   high / full.
 * - Sort: the time of one GPU depth sort of the splats, with no verdict.
 * - Splats and VRAM are counts and an estimate with no verdict: there is nothing to judge them by.
 * - Stalls: frames the browser says took over 50 ms to produce, in the last ten seconds, and the
 *   script that took most of the worst one. One without a script can be the GPU or the compositor
 *   waiting, which the numbers above cannot tell apart from the main thread.
 * - A graph of the frame rate of the latest frames, one bar each (averaged over its last four
 *   frames): 60 fps is the top, a line marks 30, and the bars are coloured like the FPS verdict, so
 *   a dip is easy to spot.
 *
 * The overlay is a plain DOM element on the page, placed over the bottom left of the canvas from
 * the canvas's bounding box, so it does not depend on how the host lays the canvas out. It polls
 * its source on animation frames instead of hooking the render loop: a host that renders on
 * demand has no such hook, and the GPU numbers land after the frame anyway.
 *
 * Adapted from the perf overlay of PlayCanvas SuperSplat (MIT, (c) PlayCanvas Ltd.).
 */
import { mean, type FrameTimings } from './framePerf';
import type { GpuMemorySource, GpuMemoryUsage } from './gpuMemory';
import type { LongFrameSummary, StallSource } from './longFrames';

/** What the overlay can ask the renderer about the Gaussian splats of the scene. */
export interface SplatCountSource {
  /** Splats loaded so far, and the total a chunked upload that is still running will reach (0 when none runs). */
  loaded(): { loaded: number; total: number };
  /** Splats drawn by the last frame, or `null` when unknown. Asynchronous: it can read the GPU back. */
  drawn(): Promise<number | null>;
  /** Smoothed GPU time of one depth sort in ms, or `null` when it is not timed (no GPU sort, or no timestamp queries). */
  sortMs?(): number | null;
}

/** What the overlay reads: the timing window and a counter that changes whenever it does. */
export interface FrameTimingSource {
  readonly timings: FrameTimings;
  readonly version: number;
  /** Where the splat counts come from; the splat row stays out of the overlay without it. */
  readonly splats?: SplatCountSource;
  /** Where the GPU memory estimate comes from; the memory row stays out without it. */
  readonly memory?: GpuMemorySource;
  /** Where the long frames of the main thread come from; the stalls row stays out without it. */
  readonly stalls?: StallSource;
}

export const OVERLAY_ID = 'we-perf-overlay';

/** The graph redraws whenever samples arrive, but numbers that change 60 times a second are unreadable. */
const TEXT_REFRESH_MS = 250;

const GRAPH_WIDTH = 180;
const GRAPH_HEIGHT = 40;
/** Distance from the canvas edge, in CSS pixels. */
const MARGIN = 12;

/** Frames the numbers are taken over: about one second at 60 Hz. The graph plots the whole window, which is longer. */
const STATS_FRAMES = 60;

/** The frame rate the viewport is judged against: a full frame rate on a 60 Hz display. It is the top of the graph. */
const FPS_TOP = 60;

/** From this frame rate up the viewport counts as running at the full 60 (leaving room for measuring jitter). */
const FPS_FULL = 55;
/** Below this frame rate it is stuttering. */
const FPS_STUTTER = 30;
/** The GPU busy this much of the time (whole percent) has little room left; from the second it is full. */
const GPU_HIGH_PCT = 50;
const GPU_FULL_PCT = 85;
/** A long frame this long or longer is a freeze rather than a hitch. */
const FREEZE_MS = 200;

/** Dark enough to read over a bright scene. The graph is cleared before each redraw, so this is the whole background. */
const GRAPH_BG = 'rgba(0, 0, 0, 0.6)';
const GRAPH_LINE = 'rgba(255, 255, 255, 0.45)';

export type Verdict = 'good' | 'warn' | 'bad';
export type Level = Verdict | 'none';

/** The rows of the overlay, top to bottom. */
export const ROW_NAMES = ['fps', 'gpu', 'sort', 'points', 'memory', 'stalls'] as const;
export type RowName = (typeof ROW_NAMES)[number];

/** The colour of a verdict: the same on the rows and on the bars of the graph. */
export const LEVEL_COLOR: Record<Level, string> = {
  good: '#4ade80',
  warn: '#facc15',
  bad: '#f87171',
  none: '#fff',
};

export type OverlayLocale = 'zh' | 'en';

/** Everything the overlay says, in one language. */
export interface OverlayText {
  /** Verdicts on the frame rate. */
  fps: Record<Verdict, string>;
  /** Verdicts on how much of the time the GPU is busy. */
  gpu: Record<Verdict, string>;
  lowest: (fps: number) => string;
  share: (pct: string) => string;
  perFrame: (ms: string) => string;
  unsupported: string;
  redraw: (pct: number) => string;
  cached: (pct: number) => string;
  /** The splats drawn, as a count text such as "8.2M" or "-". */
  drawn: (count: string) => string;
  /** The splats loaded, and the total while the scene is still loading (`null` otherwise). */
  loaded: (count: string, total: string | null) => string;
  /** Keys of the rows. */
  keys: Record<RowName, string>;
  /** The time of one sort, as a time text such as "3.20". */
  perSort: (ms: string) => string;
  /** The memory estimate, as a size text such as "1.30 GB". */
  memory: (size: string) => string;
  memoryParts: (buffers: string, textures: string) => string;
  noStalls: string;
  stalls: (count: number) => string;
  worst: (ms: number) => string;
  /** The worst long frame ran no script of the page. */
  noScript: string;
  line60: string;
  line30: string;
}

const TEXT: Record<OverlayLocale, OverlayText> = {
  zh: {
    fps: { good: '满帧', warn: '掉帧', bad: '卡顿' },
    gpu: { good: '正常', warn: '偏高', bad: '满载' },
    lowest: (fps) => `最低 ${fps}`,
    share: (pct) => `占用 ${pct}%`,
    perFrame: (ms) => `每帧 ${ms} ms`,
    unsupported: '不支持计时',
    redraw: (pct) => `重画 ${pct}%`,
    cached: (pct) => `沿用 ${pct}%`,
    drawn: (count) => `渲染 ${count}`,
    loaded: (count, total) => (total ? `已加载 ${count} / ${total}` : `已加载 ${count}`),
    keys: {
      fps: 'FPS',
      gpu: 'GPU',
      sort: '排序',
      points: '点数',
      memory: '显存',
      stalls: '主线程',
    },
    perSort: (ms) => `每次 ${ms} ms`,
    memory: (size) => `估算 ${size}`,
    memoryParts: (buffers, textures) => `缓冲 ${buffers} · 纹理 ${textures}`,
    noStalls: '无卡顿',
    stalls: (count) => `卡顿 ${count} 次`,
    worst: (ms) => `最长 ${ms} ms`,
    noScript: '非脚本（布局/渲染）',
    line60: '60帧',
    line30: '30帧',
  },
  en: {
    fps: { good: 'Smooth', warn: 'Dropping', bad: 'Laggy' },
    gpu: { good: 'Normal', warn: 'High', bad: 'Full' },
    lowest: (fps) => `low ${fps}`,
    share: (pct) => `load ${pct}%`,
    perFrame: (ms) => `${ms} ms/frame`,
    unsupported: 'unsupported',
    redraw: (pct) => `redraw ${pct}%`,
    cached: (pct) => `cached ${pct}%`,
    drawn: (count) => `rendered ${count}`,
    loaded: (count, total) => (total ? `loaded ${count} / ${total}` : `loaded ${count}`),
    keys: {
      fps: 'FPS',
      gpu: 'GPU',
      sort: 'Sort',
      points: 'Splats',
      memory: 'VRAM',
      stalls: 'Stalls',
    },
    perSort: (ms) => `${ms} ms/sort`,
    memory: (size) => `~${size}`,
    memoryParts: (buffers, textures) => `buffers ${buffers} · textures ${textures}`,
    noStalls: 'none',
    stalls: (count) => `${count} stall${count === 1 ? '' : 's'}`,
    worst: (ms) => `worst ${ms} ms`,
    noScript: 'not script (layout/render)',
    line60: '60 fps',
    line30: '30 fps',
  },
};

export const textFor = (locale: OverlayLocale): OverlayText => TEXT[locale];

/** Chinese for any `zh*` language; the browser's language when the host names none. */
export function resolveLocale(locale?: string): OverlayLocale {
  const language = locale ?? (typeof navigator === 'undefined' ? '' : (navigator.language ?? ''));
  return language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export const formatMs = (ms: number): string => (ms >= 10 ? ms.toFixed(1) : ms.toFixed(2));

/** A splat count the way a person says it: 999K, 12.4M. */
export function formatCount(count: number): string {
  if (count >= 999_500) return `${(count / 1e6).toFixed(1)}M`;
  if (count >= 1000) return `${Math.round(count / 1e3)}K`;
  return String(Math.round(count));
}

/** A memory size the way a person says it: 512 KB, 5.5 MB, 813 MB, 1.30 GB. */
export function formatBytes(bytes: number): string {
  const MB = 1024 * 1024;
  if (bytes >= 999.5 * MB) return `${(bytes / (MB * 1024)).toFixed(2)} GB`;
  if (bytes >= MB) {
    const size = bytes / MB;
    const rounded = Math.round(size * 10) / 10;
    return rounded >= 100 ? `${Math.round(size)} MB` : `${rounded.toFixed(1)} MB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Verdict on a frame rate, against a full 60. */
export const levelOf = (fps: number): Verdict => (fps >= FPS_FULL ? 'good' : fps >= FPS_STUTTER ? 'warn' : 'bad');

/** Verdict on how much of the time the GPU is busy, in whole percent. */
export const gpuLevelOf = (pct: number): Verdict =>
  pct >= GPU_FULL_PCT ? 'bad' : pct >= GPU_HIGH_PCT ? 'warn' : 'good';

/** One line of the overlay: a reading with its verdict, and what it is made of, dimmer. */
export interface OverlayRow {
  text: string;
  detail: string;
  level: Level;
}

/** What the overlay knows about the scene's splats: loaded so far, the total while loading, drawn (`null` until read) and the time of one sort. */
export interface SplatCounts {
  loaded: number;
  total: number;
  drawn: number | null;
  /** One GPU depth sort in ms; `null` or absent when it is not timed. */
  sortMs?: number | null;
}

/** What the overlay reads besides the timing window and the splat counts. */
export interface OverlayExtras {
  /** The GPU memory estimate; `null` or absent without one. */
  memory?: GpuMemoryUsage | null;
  /** The long frames of the main thread; `null` or absent where the browser cannot report them. */
  stalls?: LongFrameSummary | null;
}

export interface OverlayView {
  fps: OverlayRow;
  /** How much of the time the GPU is busy ({@link gpuBusyRow}), with what it needs for a frame; rated normal / high / full. */
  gpu: OverlayRow;
  /** The time of one GPU depth sort of the splats, or `null` when it is not timed. */
  sort: OverlayRow | null;
  /** Splats drawn and loaded, or `null` without a scene that has splats. */
  points: OverlayRow | null;
  /** The GPU memory the renderer has asked for, or `null` without an estimate. */
  memory: OverlayRow | null;
  /** The long frames of the main thread in the last seconds, or `null` where the browser cannot tell. */
  stalls: OverlayRow | null;
  /** Target size, or `null` before the first frame. */
  note: string | null;
  /** Share of the latest GPU samples that redrew the static layer or reused its cache; `null` while none reused it. */
  cache: { redraw: string; cached: string } | null;
  /** The frame rate at each drawn frame, averaged over it and the ones just before it ({@link frameRates}), oldest first; `null` before the second frame. */
  graph: { fps: readonly number[] } | null;
}

const NONE: OverlayRow = { text: '-', detail: '', level: 'none' };

/** How many frames fit in a second at the average interval of the drawn frames; `null` without a usable one. */
function averageFps(intervals: readonly number[]): number | null {
  const average = mean(intervals);
  return average === null || average <= 0 ? null : 1000 / average;
}

/**
 * The frame rate over the drawn frames, and the lowest the graph dips to over them: the lowest rate
 * of any {@link GRAPH_SMOOTH_FRAMES} frames in a row, the same bars the graph shows, so it is a dip
 * you can see and not a single frame's blip. Only whole sets count: the first bars of the window
 * would reach back past it.
 */
function fpsRow(intervals: readonly number[], text: OverlayText): OverlayRow {
  const fps = averageFps(intervals);
  if (fps === null) return NONE;
  const level = levelOf(fps);
  const bars = frameRates(intervals).slice(GRAPH_SMOOTH_FRAMES - 1);
  // fewer frames than one set: all of them are the set
  const lowest = bars.length > 0 ? Math.min(...bars) : fps;
  return { text: `${fps.toFixed(1)}  ${text.fps[level]}`, detail: text.lowest(Math.round(lowest)), level };
}

/**
 * How much of the time the GPU is busy: what it needs for a drawn frame times the frames drawn per
 * second, so it reads like the utilization of a system monitor and never passes 100%. It is rated
 * on the whole percent that is shown, so a reading is never in a state that its number does not
 * say. Without a frame rate there is no share, only the time.
 */
function gpuBusyRow(ms: number, fps: number | null, text: OverlayText): OverlayRow {
  const detail = text.perFrame(formatMs(ms));
  if (fps === null) return { text: '-', detail, level: 'none' };
  const pct = Math.round(Math.min(1, (ms * fps) / 1000) * 100);
  const level = gpuLevelOf(pct);
  return { text: `${text.share(pct === 0 ? '<1' : String(pct))}  ${text.gpu[level]}`, detail, level };
}

/** The time of one GPU depth sort. It is a cost per sort, not a share of anything, so no verdict. */
function sortRow(ms: number, text: OverlayText): OverlayRow {
  return { text: text.perSort(formatMs(ms)), detail: '', level: 'none' };
}

/** The memory estimate and what it is made of. There is nothing to judge it by, so no verdict. */
function memoryRow(usage: GpuMemoryUsage, text: OverlayText): OverlayRow {
  return {
    text: text.memory(formatBytes(usage.bytes)),
    detail: text.memoryParts(formatBytes(usage.bufferBytes), formatBytes(usage.textureBytes)),
    level: 'none',
  };
}

/** The long frames of the main thread: how many, and the worst one with where its time went. */
function stallsRow(summary: LongFrameSummary, text: OverlayText): OverlayRow {
  if (summary.count === 0) return { text: text.noStalls, detail: '', level: 'good' };
  return {
    text: text.stalls(summary.count),
    detail: `${text.worst(summary.longestMs)} · ${summary.source || text.noScript}`,
    level: summary.longestMs >= FREEZE_MS ? 'bad' : 'warn',
  };
}

/** Only worth a mention once some frame reused the cache; scenes that never cache would just show "redraw 100%". */
function cacheShare(cached: readonly boolean[], text: OverlayText): OverlayView['cache'] {
  const reused = cached.filter(Boolean).length;
  if (reused === 0) return null;
  const cachedPct = Math.round((reused * 100) / cached.length);
  return { redraw: text.redraw(100 - cachedPct), cached: text.cached(cachedPct) };
}

/**
 * Frames each bar of the graph averages over. Frames often reach the GPU in uneven bursts (two close
 * together, then a wait for it), and one frame alone then reads fast, slow, fast, slow, though the
 * frame rate is steady: what a viewer sees is the pace over a few frames.
 */
const GRAPH_SMOOTH_FRAMES = 4;

/**
 * The frame rate at each drawn frame, averaged over it and the frames just before it (up to
 * {@link GRAPH_SMOOTH_FRAMES} of them, fewer at the start). `intervals` are the times between
 * consecutive drawn frames, in ms; a stretch of frames that took no time is an unbounded rate.
 */
export function frameRates(intervals: readonly number[]): number[] {
  const rates: number[] = [];
  let sum = 0;
  for (let i = 0; i < intervals.length; i++) {
    sum += intervals[i] ?? 0;
    if (i >= GRAPH_SMOOTH_FRAMES) sum -= intervals[i - GRAPH_SMOOTH_FRAMES] ?? 0;
    const frames = Math.min(i + 1, GRAPH_SMOOTH_FRAMES);
    rates.push(sum > 0 ? (frames * 1000) / sum : Number.POSITIVE_INFINITY);
  }
  return rates;
}

/** Splats drawn and loaded; there is no verdict on them, only a count. Left out when no scene has splats. */
function pointsRow(splats: SplatCounts | null, text: OverlayText): OverlayRow | null {
  if (!splats || (splats.loaded <= 0 && splats.total <= 0)) return null;
  return {
    text: text.drawn(splats.drawn === null ? '-' : formatCount(splats.drawn)),
    // The total only while the scene is still arriving.
    detail: text.loaded(formatCount(splats.loaded), splats.total > splats.loaded ? formatCount(splats.total) : null),
    level: 'none',
  };
}

/** What the overlay shows for a timing window (and, when the scene has splats, their counts). */
export function buildOverlayView(
  timings: FrameTimings,
  text: OverlayText = TEXT.en,
  splats: SplatCounts | null = null,
  extras: OverlayExtras = {},
): OverlayView {
  const intervals = timings.interval.slice(-STATS_FRAMES);
  const fps = averageFps(intervals);
  const gpu = mean(timings.gpu.slice(-STATS_FRAMES));
  const rates = frameRates(timings.interval);
  const memory = extras.memory ? memoryRow(extras.memory, text) : null;
  const stalls = extras.stalls ? stallsRow(extras.stalls, text) : null;
  const sortMs = splats?.sortMs;
  const base = {
    fps: fpsRow(intervals, text),
    sort: typeof sortMs === 'number' ? sortRow(sortMs, text) : null,
    points: pointsRow(splats, text),
    memory,
    stalls,
    note: timings.width > 0 ? `${timings.width}x${timings.height}` : null,
    // The graph needs no GPU timing: it is drawn on devices that cannot take it too.
    graph: rates.length > 0 ? { fps: rates } : null,
  };

  if (gpu === null) {
    // GPU reports arrive asynchronously, so the first frames after enabling have none yet: that
    // is not the same as a device without timestamp-query support.
    const gpuRow: OverlayRow = timings.gpuSupported ? NONE : { text: text.unsupported, detail: '', level: 'none' };
    return { ...base, gpu: gpuRow, cache: null };
  }

  return {
    ...base,
    gpu: gpuBusyRow(gpu, fps, text),
    cache: cacheShare(timings.gpuCached.slice(-STATS_FRAMES), text),
  };
}

function styled<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style: Partial<CSSStyleDeclaration>,
  text = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  Object.assign(element.style, style);
  element.textContent = text;
  return element;
}

interface RowElements {
  line: HTMLDivElement;
  key: HTMLSpanElement;
  value: HTMLSpanElement;
  detail: HTMLSpanElement;
}

/** The titles (the names of the rows) are orange; the rest is white, or in the colour of its verdict. */
const TITLE_COLOR = '#fb923c';

/** The rows that are on screen from the start; the others appear once they have something to show. */
const ALWAYS_SHOWN: readonly RowName[] = ['fps', 'gpu'];

/** Where a frame rate sits on the graph, in px from its top: 60 fps is the top, the rest in proportion. */
const markY = (fps: number): number => GRAPH_HEIGHT - Math.round((fps / FPS_TOP) * GRAPH_HEIGHT);

export class PerfOverlay {
  private readonly root: HTMLDivElement;
  private readonly rows: Record<RowName, RowElements>;
  private readonly marks: { sixty: HTMLSpanElement; thirty: HTMLSpanElement };
  private readonly graph: HTMLCanvasElement;
  private readonly graphContext: CanvasRenderingContext2D | null;
  private readonly noteText: HTMLSpanElement;
  private readonly redrawShare: HTMLSpanElement;
  private readonly cachedShare: HTMLSpanElement;
  private locale: OverlayLocale;
  private text: OverlayText;
  private frame = 0;
  private lastText = Number.NEGATIVE_INFINITY;
  private lastVersion = -1;
  private disposed = false;
  /** The latest drawn-splat count the renderer answered with; kept while a newer answer is pending or fails. */
  private drawn: number | null = null;
  private drawnPending = false;

  /** `locale` is the host's language (`zh*` for Chinese, anything else for English); the browser's when omitted. */
  constructor(
    private readonly target: HTMLCanvasElement,
    private readonly source: FrameTimingSource,
    locale?: string,
  ) {
    this.locale = resolveLocale(locale);
    this.text = textFor(this.locale);

    this.root = styled('div', {
      position: 'fixed',
      // Hidden until it has been placed over the canvas.
      display: 'none',
      zIndex: '10000',
      pointerEvents: 'none',
      fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
      fontSize: '12px',
      lineHeight: '1.35',
      color: '#fff',
      textShadow: '1px 1px 4px #000',
      whiteSpace: 'pre',
    });
    this.root.id = OVERLAY_ID;

    const row = (name: RowName): RowElements => {
      const line = styled('div', { display: 'flex', alignItems: 'baseline', padding: '1px 0' });
      line.dataset.row = name;
      const keyLabel = styled('span', { minWidth: '6ch', fontWeight: 'bold', color: TITLE_COLOR });
      const value = styled('span', { fontVariantNumeric: 'tabular-nums' });
      value.dataset.part = 'value';
      const detail = styled('span', { marginLeft: '10px', fontVariantNumeric: 'tabular-nums' });
      detail.dataset.part = 'detail';
      line.append(keyLabel, value, detail);
      this.root.append(line);
      return { line, key: keyLabel, value, detail };
    };
    this.rows = Object.fromEntries(ROW_NAMES.map((name) => [name, row(name)])) as Record<RowName, RowElements>;
    // The other rows wait for what they show: a scene with splats, a source to read, a first frame.
    for (const name of ROW_NAMES) if (!ALWAYS_SHOWN.includes(name)) this.rows[name].line.style.display = 'none';

    const box = styled('div', {
      position: 'relative',
      width: `${GRAPH_WIDTH}px`,
      height: `${GRAPH_HEIGHT}px`,
      marginTop: '4px',
    });
    this.graph = styled('canvas', {
      display: 'block',
      // Inline, so a page rule for canvases (a reset's `max-width: 100%`, a margin) cannot move or squeeze it.
      margin: '0',
      maxWidth: 'none',
      width: `${GRAPH_WIDTH}px`,
      height: `${GRAPH_HEIGHT}px`,
      borderRadius: '2px',
      outline: '1px solid rgba(255, 255, 255, 0.15)',
    });
    this.graph.width = GRAPH_WIDTH;
    this.graph.height = GRAPH_HEIGHT;
    this.graphContext = this.graph.getContext('2d');
    // Labels of the 60 fps line (the top) and the 30 fps line, just right of the graph and centred
    // on their lines, kept on the graph.
    const mark = (fps: 60 | 30): HTMLSpanElement => {
      const label = styled('span', {
        position: 'absolute',
        top: `${Math.max(0, markY(fps) - 6)}px`,
        left: `${GRAPH_WIDTH + 5}px`,
        fontSize: '10px',
        lineHeight: '12px',
      });
      label.dataset.mark = String(fps);
      return label;
    };
    this.marks = { sixty: mark(60), thirty: mark(30) };
    box.append(this.graph, this.marks.sixty, this.marks.thirty);
    this.root.append(box);

    const note = styled('div', { fontVariantNumeric: 'tabular-nums' });
    this.noteText = styled('span', {});
    this.redrawShare = styled('span', {});
    this.cachedShare = styled('span', {});
    note.append(this.noteText, this.redrawShare, this.cachedShare);
    this.root.append(note);

    this.applyStaticText();
    document.body.appendChild(this.root);
    this.frame = requestAnimationFrame(this.tick);
  }

  /** Switch the language; everything is drawn again on the next frame. */
  setLocale(locale?: string): void {
    this.locale = resolveLocale(locale);
    this.text = textFor(this.locale);
    this.applyStaticText();
    this.lastText = Number.NEGATIVE_INFINITY;
    this.lastVersion = -1;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.root.remove();
  }

  private applyStaticText(): void {
    this.root.dataset.locale = this.locale;
    for (const name of ROW_NAMES) this.rows[name].key.textContent = this.text.keys[name];
    this.marks.sixty.textContent = this.text.line60;
    this.marks.thirty.textContent = this.text.line30;
  }

  private readonly tick = (): void => {
    if (this.disposed) return;
    this.frame = requestAnimationFrame(this.tick);
    this.update(performance.now());
  };

  private update(now: number): void {
    const version = this.source.version;
    const changed = version !== this.lastVersion;
    const textDue = now - this.lastText >= TEXT_REFRESH_MS;
    if (!changed && !textDue) return;
    this.lastVersion = version;

    const splats = this.source.splats;
    const counts: SplatCounts | null = splats
      ? { ...splats.loaded(), drawn: this.drawn, sortMs: splats.sortMs?.() ?? null }
      : null;
    const view = buildOverlayView(this.source.timings, this.text, counts, {
      memory: this.source.memory?.read() ?? null,
      stalls: this.source.stalls?.summary() ?? null,
    });
    if (changed) this.drawGraph(view.graph);
    if (!textDue) return;
    this.lastText = now;
    // The answer lands for the next refresh.
    this.pollDrawn();
    for (const name of ROW_NAMES) this.showRow(this.rows[name], view[name]);
    this.noteText.textContent = view.note ?? '';
    this.redrawShare.textContent = view.cache ? `  ${view.cache.redraw}` : '';
    this.cachedShare.textContent = view.cache ? `  ${view.cache.cached}` : '';
    this.place();
  }

  /**
   * Ask the renderer how many splats were drawn. It can be a GPU readback that takes a few frames, so
   * only one is in flight at a time; a failed or empty answer leaves the last count on show.
   */
  private pollDrawn(): void {
    const splats = this.source.splats;
    if (!splats || this.drawnPending) return;
    this.drawnPending = true;
    // A throw while asking is a failed answer too.
    new Promise<number | null>((resolve) => resolve(splats.drawn()))
      .then(
        (count) => {
          if (count !== null && !this.disposed) this.drawn = count;
        },
        () => undefined,
      )
      .finally(() => {
        this.drawnPending = false;
      });
  }

  private showRow(row: RowElements, view: OverlayRow | null): void {
    row.line.style.display = view ? 'flex' : 'none';
    if (!view) return;
    row.value.textContent = view.text;
    row.value.dataset.level = view.level;
    row.value.style.color = LEVEL_COLOR[view.level];
    row.detail.textContent = view.detail;
  }

  /** Bottom left of the canvas, hidden while the canvas is detached or has no size. */
  private place(): void {
    const rect = this.target.getBoundingClientRect();
    const visible = this.target.isConnected && rect.width > 0 && rect.height > 0;
    this.root.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    this.root.style.left = `${Math.round(rect.left) + MARGIN}px`;
    this.root.style.top = `${Math.round(rect.bottom - this.root.offsetHeight) - MARGIN}px`;
  }

  /**
   * The 60 fps line along the top and the 30 fps line through the middle are drawn even before
   * there is data, so the reference is there from the start.
   */
  private drawGraph(graph: OverlayView['graph']): void {
    const ctx = this.graphContext;
    if (!ctx) return;
    // The background is translucent: without clearing first, every redraw would leave the previous
    // frame's bars (shifted a pixel as the window scrolls) fading underneath the new ones.
    ctx.clearRect(0, 0, GRAPH_WIDTH, GRAPH_HEIGHT);
    ctx.fillStyle = GRAPH_BG;
    ctx.fillRect(0, 0, GRAPH_WIDTH, GRAPH_HEIGHT);

    if (graph) {
      // The whole window stretched to fill the width, oldest on the left. The sample count varies
      // with the frame rate, so columns are placed by proportion rather than given a fixed width.
      const { fps } = graph;
      const n = fps.length;
      let colour = '';
      for (let i = 0; i < n; i++) {
        const rate = fps[i] ?? 0;
        const next = LEVEL_COLOR[levelOf(rate)];
        if (next !== colour) ctx.fillStyle = colour = next;
        const x0 = Math.round((i * GRAPH_WIDTH) / n);
        const x1 = Math.round(((i + 1) * GRAPH_WIDTH) / n);
        // At least a pixel: a very slow frame must not look like a missing sample.
        const height = Math.max(1, Math.round((Math.min(rate, FPS_TOP) / FPS_TOP) * GRAPH_HEIGHT));
        ctx.fillRect(x0, GRAPH_HEIGHT - height, Math.max(1, x1 - x0), height);
      }
    }

    ctx.fillStyle = GRAPH_LINE;
    ctx.fillRect(0, 0, GRAPH_WIDTH, 1);
    ctx.fillRect(0, markY(FPS_STUTTER), GRAPH_WIDTH, 1);
  }
}
