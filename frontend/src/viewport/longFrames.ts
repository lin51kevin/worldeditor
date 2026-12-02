/**
 * Watches the browser's long animation frames: frames that took over 50 ms to produce (the Long
 * Animation Frames API, Chromium only), with the script that held them up. Such a frame is a
 * visible hitch whatever the GPU is doing. It says the page was slow to make a frame, not whose
 * fault it was: one that ran no script can be the GPU or the compositor making the page wait.
 */

const ENTRY_TYPE = 'long-animation-frame';

/** The frames that are kept and counted: the latest ten seconds. */
export const LONG_FRAME_WINDOW_MS = 10_000;
const MAX_SOURCE_LENGTH = 48;

export interface LongFrameSummary {
  /** Long frames in the window. */
  count: number;
  /** The longest of them in ms, or 0 when there is none. */
  longestMs: number;
  /** Where the longest one spent its time (`function @ file`); empty when it ran no script. */
  source: string;
}

/** What the overlay reads the long frames from. */
export interface StallSource {
  /** `null` where the browser cannot report long frames. */
  summary(): LongFrameSummary | null;
}

interface ScriptTiming {
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  duration?: number;
}

interface FrameEntry {
  startTime: number;
  duration: number;
  scripts?: readonly ScriptTiming[];
}

interface Frame {
  end: number;
  duration: number;
  source: string;
}

const fileName = (url: string | undefined): string => {
  const path = url?.split(/[?#]/, 1)[0] ?? '';
  return path.slice(path.lastIndexOf('/') + 1);
};

/** The script that took most of the frame, as `function @ file`; empty when the frame ran none. */
function sourceOf(scripts: readonly ScriptTiming[] | undefined): string {
  let main: ScriptTiming | undefined;
  for (const script of scripts ?? []) if (!main || (script.duration ?? 0) > (main.duration ?? 0)) main = script;
  if (!main) return '';
  const text = [main.sourceFunctionName || main.invoker, fileName(main.sourceURL)].filter(Boolean).join(' @ ');
  return text.length > MAX_SOURCE_LENGTH ? `${text.slice(0, MAX_SOURCE_LENGTH - 1)}…` : text;
}

export class LongFrameMonitor implements StallSource {
  private observer: PerformanceObserver | null = null;
  private frames: Frame[] = [];
  private readonly now: () => number;

  /** `env` replaces the browser's observer and clock; for tests. */
  constructor(env: { observer?: typeof PerformanceObserver; now?: () => number } = {}) {
    this.now = env.now ?? (() => performance.now());
    const Observer = 'observer' in env ? env.observer : typeof PerformanceObserver === 'undefined' ? undefined : PerformanceObserver;
    if (!Observer?.supportedEntryTypes?.includes(ENTRY_TYPE)) return;
    try {
      const observer = new Observer((list) => this.record(list.getEntries() as unknown as readonly FrameEntry[]));
      // Only frames from now on: the ones before the overlay was switched on are not its business.
      observer.observe({ type: ENTRY_TYPE });
      this.observer = observer;
    } catch {
      // The browser refused: there are no long-frame numbers.
    }
  }

  summary(): LongFrameSummary | null {
    if (!this.observer) return null;
    const now = this.now();
    this.frames = this.frames.filter((frame) => now - frame.end <= LONG_FRAME_WINDOW_MS);
    let longest: Frame | undefined;
    for (const frame of this.frames) {
      if (!longest || frame.duration > longest.duration) longest = frame;
    }
    return {
      count: this.frames.length,
      longestMs: longest ? Math.round(longest.duration) : 0,
      source: longest?.source ?? '',
    };
  }

  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.frames = [];
  }

  private record(entries: readonly FrameEntry[]): void {
    for (const entry of entries) {
      this.frames.push({
        end: entry.startTime + entry.duration,
        duration: entry.duration,
        source: sourceOf(entry.scripts),
      });
    }
  }
}
