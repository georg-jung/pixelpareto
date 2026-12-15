/**
 * State of one comparison: which image is open, the settings being tried,
 * and the last encode. No DOM, so it can be tested with a fake backend.
 *
 * Each settings change restarts a debounce timer. When it fires, the photo
 * is encoded (size and pixels appear), then measured (SSIMULACRA2, PSNR).
 * Measuring is slow in WebAssembly (about 2 s per megapixel), so it is a
 * separate step.
 *
 * Cancellation: the worker drops queued requests that newer ones replace.
 * An encode for older settings that finishes anyway is shown (labelled
 * with its settings, because the worker's pixels are now that JPEG) but not
 * measured. A WASM call cannot
 * be interrupted, though. A plain encode that is already running is left to
 * finish. A running measurement or target search (many encodes and
 * measurements) is abandoned by terminating the worker and opening the
 * photo in a new one. Reading and decoding the photo again is much faster
 * than waiting.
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
  /** How often a worker was replaced to abandon slow, outdated work. */
  restarts: number;
  error: { code: string; message: string } | null;
}

export interface SessionDeps {
  /** Creates a worker; called again to replace one that is busy with outdated work. */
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
  kind: 'open' | 'encode' | 'measure';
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
    restarts: 0,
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

  get current(): Settings {
    return this.settings;
  }

  private emit(): void {
    if (!this.closed) this.deps.onChange(this.state);
  }

  /** Open a photo (replacing the current one), then encode and measure it. */
  async open(file: Blob): Promise<void> {
    this.file = file;
    this.cancelTimer();
    Object.assign(this.state, {
      phase: 'opening',
      info: null,
      report: null,
      encodedSettings: null,
      progress: 0,
      error: null,
    } satisfies Partial<SessionState>);
    this.state.jpegGeneration += 1;
    await this.run(true);
  }

  /** New settings from the controls: re-encode after the debounce. */
  update(settings: Settings): void {
    this.settings = settings;
    if (this.closed || this.file === null) return;
    this.cancelTimer();
    // Whatever is on its way is for older settings.
    this.request += 1;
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

  /** The last result is for the settings on screen and measured. */
  get upToDate(): boolean {
    return this.state.phase === 'ready' && JSON.stringify(this.state.encodedSettings) === JSON.stringify(this.settings);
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

    if (this.broken || (this.busy && (this.busy.kind === 'measure' || this.busy.slow))) {
      // Abandon slow, outdated work (a new worker is faster than waiting),
      // or replace a worker that failed.
      this.backend.terminate();
      this.backend = this.deps.backend();
      this.busy = null;
      this.broken = false;
      this.state.restarts += 1;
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
      // Decode and color run only when the color handling changed.
      const weights = [0.15, 0.1, 0.7, 0.05];
      const before = weights.slice(0, stage).reduce((a, b) => a + b, 0);
      this.state.progress = Math.min(1, before + (weights[stage] ?? 0) * fraction);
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
    const measured = working({ kind: 'measure', slow: true });
    const m = await backend.measure();
    measured();
    if (!m.ok) return failed(m);
    if (stale()) return;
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
    this.file = null;
    this.cancelTimer();
    this.request += 1;
    Object.assign(this.state, {
      phase: 'opening',
      info: null,
      report: null,
      encodedSettings: null,
      progress: 0,
      error: null,
    } satisfies Partial<SessionState>);
  }

  /** Prepare and encode again (after the worker lost its image, e.g. a crash). */
  retry(): void {
    if (this.closed || this.file === null) return;
    this.request += 1;
    void this.run(true);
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
    this.backend.terminate();
  }
}
