/**
 * State of one comparison: which image is open, the settings being tried,
 * and the last encode. No DOM, so it can be tested with a fake backend.
 *
 * Each settings change restarts a debounce timer. When it fires, the photo
 * is encoded (size and pixels appear), then measured (SSIMULACRA2, PSNR).
 * Measuring is slow in WebAssembly (about 2 s per megapixel) and a WASM
 * call blocks its worker, so it runs in a second, short-lived worker that
 * opens the photo itself and gets the JPEG: the view worker stays free to
 * render while it runs.
 *
 * Cancellation: the worker drops queued requests that newer ones replace.
 * An encode for older settings that finishes anyway is shown (labelled
 * with its settings, because the worker's pixels are now that JPEG) but not
 * measured. A WASM call cannot be interrupted, though: a plain encode that
 * is already running is left to finish; a running measurement is abandoned
 * by terminating its worker; a running target search (many encodes and
 * measurements) by replacing the view worker and opening the photo again,
 * which is much faster than waiting.
 */

import type { Settings } from '../settings/model';
import type { CompareBackend, Outcome, Rendered } from '../worker/compare-client';
import type { ConversionReport, PreviewInfo, RenderRequest } from '../worker/protocol';

/** Quiet time after the last change before re-encoding. */
export const ENCODE_DEBOUNCE_MS = 300;

export type ComparePhase = 'opening' | 'encoding' | 'measuring' | 'ready' | 'error';

/** Settings the comparison view changes; everything else comes from the settings panel. */
export type CompareSettings = Pick<
  Settings,
  'quality' | 'targetSsimulacra2' | 'chroma' | 'progressive' | 'effort' | 'color'
>;

/** The part of `s` the comparison view controls. */
export function pickCompare(s: Settings): CompareSettings {
  return {
    quality: s.quality,
    targetSsimulacra2: s.targetSsimulacra2,
    chroma: s.chroma,
    progressive: s.progressive,
    effort: s.effort,
    color: s.color,
  };
}

/** `base` with the comparison's choices applied ("Apply to batch"). */
export function applyCompare(base: Settings, c: CompareSettings): Settings {
  return { ...base, ...pickCompare({ ...base, ...c }) };
}

export interface SessionState {
  phase: ComparePhase;
  info: PreviewInfo | null;
  /** Report of the last finished encode of this photo; `metrics` once measured. */
  report: ConversionReport | null;
  /** The settings `report` was made with. */
  encodedSettings: Settings | null;
  /** Counts finished encodes; renders of the JPEG and difference layers are valid for one value. */
  jpegGeneration: number;
  /** Bumped whenever the photo is prepared (renders of the original must be redone). */
  sourceGeneration: number;
  /** Encode progress 0–1 while encoding. */
  progress: number;
  /** The worker holds the JPEG of `report` (false while it prepares the photo again). */
  jpegReady: boolean;
  error: { code: string; message: string } | null;
}

export interface SessionDeps {
  /** Creates a worker: the view's, one per measurement, and replacements. */
  backend: () => CompareBackend;
  /** Encoder settings: the panel's, with the comparison's choices on top. */
  settings: Settings;
  onChange(state: SessionState): void;
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  debounceMs?: number;
}

/** What the worker is doing for this session. */
interface Busy {
  kind: 'open' | 'encode';
  /** A target search (several encodes and measurements). */
  slow: boolean;
}

export class CompareSession {
  private settings: Settings;
  private backend: CompareBackend;
  private file: Blob | null = null;
  private timer: unknown = null;
  /** Number of the newest request; older ones are not measured or continued. */
  private request = 0;
  private busy: Busy | null = null;
  /** The worker measuring the last encode, if any. */
  private measurer: CompareBackend | null = null;
  /** The worker failed as a whole; the next run replaces it. */
  private broken = false;
  private closed = false;
  readonly state: SessionState = {
    phase: 'opening',
    info: null,
    report: null,
    encodedSettings: null,
    jpegGeneration: 0,
    sourceGeneration: 0,
    progress: 0,
    jpegReady: false,
    error: null,
  };
  private readonly setTimer: (f: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly deps: SessionDeps) {
    this.settings = deps.settings;
    this.backend = deps.backend();
    this.setTimer = deps.setTimer ?? ((f, ms) => setTimeout(f, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  private emit(): void {
    if (!this.closed) this.deps.onChange(this.state);
  }

  /** Open a photo (replacing the current one), then encode and measure it. */
  async open(file: Blob): Promise<void> {
    this.reset();
    this.file = file;
    this.state.jpegGeneration += 1;
    await this.run(true);
  }

  private reset(): void {
    this.cancelTimer();
    this.stopMeasuring();
    Object.assign(this.state, {
      phase: 'opening',
      info: null,
      report: null,
      encodedSettings: null,
      jpegReady: false,
      progress: 0,
      error: null,
    } satisfies Partial<SessionState>);
  }

  /** New settings from the controls: re-encode after the debounce. */
  update(settings: Settings): void {
    this.settings = settings;
    if (this.closed || this.file === null) return;
    this.cancelTimer();
    // Whatever is on its way is for older settings.
    this.request += 1;
    this.stopMeasuring();
    if (this.state.phase !== 'opening') {
      this.state.phase = 'encoding';
      this.state.progress = 0;
      this.state.error = null;
      this.emit();
    }
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.run(false);
    }, this.deps.debounceMs ?? ENCODE_DEBOUNCE_MS);
  }

  /**
   * Bring the result up to date with the current settings: (re)open when
   * needed, encode, measure. Stops as soon as a newer request supersedes it.
   */
  private async run(reopen: boolean): Promise<void> {
    const n = ++this.request;
    const file = this.file;
    if (!file) return;
    const stale = () => n !== this.request || this.closed;

    if (this.broken || this.busy?.slow) {
      // Abandon an outdated target search (a new worker is faster than
      // waiting), or replace a worker that failed.
      this.backend.terminate();
      this.backend = this.deps.backend();
      this.busy = null;
      this.broken = false;
      reopen = true;
    }
    const backend = this.backend;
    const current = () => backend === this.backend && file === this.file && !this.closed;
    /** Mark the worker busy with `b` until the returned function is called. */
    const working = (b: Busy) => {
      this.busy = b;
      return () => {
        if (this.busy === b) this.busy = null;
      };
    };
    const failed = (r: { cancelled: boolean; code: string; message: string }) => {
      if (r.code === 'worker-failed' && current()) this.broken = true;
      if (!stale() && !r.cancelled) this.fail(r);
    };

    if (reopen) {
      // The new preparation holds no JPEG until the encode below.
      this.state.jpegReady = false;
      this.state.phase = this.state.info ? 'encoding' : 'opening';
      this.state.progress = 0;
      this.state.error = null;
      this.emit();
      const done = working({ kind: 'open', slow: false });
      const r = await backend.open(file, this.settings.color);
      done();
      if (r.ok && current()) {
        // Prepared, even if this request is outdated: renders use it.
        this.state.info = r.value;
        this.state.sourceGeneration += 1;
      }
      if (!r.ok) return failed(r);
      if (stale()) return;
    }

    const settings = this.settings;
    this.state.phase = 'encoding';
    this.state.progress = 0;
    this.state.error = null;
    this.emit();
    const encoded = working({ kind: 'encode', slow: settings.targetSsimulacra2 !== null });
    const e = await backend.encode(settings, (stage, fraction) => {
      if (stale()) return;
      // Encode (stage 2) is nearly all the work; decode and color run only
      // when the color handling changed, metadata is quick.
      this.state.progress = stage < 2 ? 0 : stage === 2 ? 0.9 * fraction : 0.9 + 0.1 * fraction;
      this.emit();
    });
    encoded();
    if (!e.ok) return failed(e);
    if (!current()) return;
    // The worker now holds this JPEG (and, after a color change, this
    // preparation), so renders show it: take its report even when newer
    // settings are pending, labelled with the settings it was made with.
    if (e.value.info) {
      this.state.info = e.value.info;
      this.state.sourceGeneration += 1;
    }
    this.state.report = e.value.report;
    this.state.encodedSettings = settings;
    this.state.jpegReady = true;
    this.state.jpegGeneration += 1;
    if (stale()) {
      // Not measured: a newer encode follows.
      this.emit();
      return;
    }
    this.state.progress = 1;
    if (e.value.report.metrics) {
      this.state.phase = 'ready';
      this.emit();
      return;
    }

    this.state.phase = 'measuring';
    this.emit();
    this.stopMeasuring();
    const measurer = this.deps.backend();
    this.measurer = measurer;
    const opened = await measurer.open(file, settings.color);
    const m = opened.ok ? await measurer.measure(e.value.jpeg) : opened;
    measurer.terminate();
    if (this.measurer === measurer) this.measurer = null;
    if (stale()) return;
    if (!m.ok) {
      if (!m.cancelled) this.fail(m);
      return;
    }
    this.state.report = { ...e.value.report, metrics: m.value };
    this.state.phase = 'ready';
    this.emit();
  }

  private fail(r: { code: string; message: string }): void {
    this.state.phase = 'error';
    this.state.error = { code: r.code, message: r.message };
    this.emit();
  }

  /** Render pixels; the caller checks the generations it rendered for. */
  async render(slot: string, request: RenderRequest): Promise<Outcome<Rendered>> {
    const r = await this.backend.render(slot, request);
    if (!r.ok && r.code === 'worker-failed') this.broken = true;
    return r;
  }

  /** Forget the open photo (another one is about to be opened). */
  clear(): void {
    this.reset();
    this.file = null;
    this.request += 1;
  }

  /** Prepare and encode again (after the worker lost its image, e.g. a crash). */
  retry(): void {
    if (this.closed || this.file === null) return;
    this.request += 1;
    void this.run(true);
  }

  private stopMeasuring(): void {
    this.measurer?.terminate();
    this.measurer = null;
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  /** Stop everything and release the worker. */
  close(): void {
    this.closed = true;
    this.cancelTimer();
    this.stopMeasuring();
    this.backend.terminate();
  }
}
