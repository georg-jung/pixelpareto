/**
 * Batch controller: scan → plan → convert, with a per-file state machine
 *
 *   queued → reading → converting(stage, fraction) → writing → done
 *                                                            ↘ skipped | failed(code, message)
 *
 * and batch-level pause/resume/cancel/retry. UI-agnostic: the view
 * subscribes and renders from `snapshot()`.
 *
 * Snapshot semantics: the folder is enumerated once when it is opened (or
 * re-planned before starting); JPEGs created during the run are never
 * ingested.
 */

import { classifyFsError, type DirectoryAdapter, type DirPath, type FsError } from '../fs/types';
import type { Prefs, Settings } from '../settings/model';
import { toWireSettings } from '../settings/model';
import type { ConvertWorker } from '../worker/client';
import type { ConversionReport } from '../worker/protocol';
import { type ExistingPolicy, isInput, plan } from './naming';
import { WorkerPool } from './pool';

export type ItemStatus = 'queued' | 'reading' | 'converting' | 'writing' | 'done' | 'skipped' | 'failed';

export interface BatchItem {
  readonly id: number;
  readonly dir: DirPath;
  readonly input: string;
  readonly output: string;
  readonly action: 'write' | 'replace' | 'skip';
  readonly inputBytes: number;
  status: ItemStatus;
  /** Pipeline stage index while converting (see STAGES), -1 otherwise. */
  stage: number;
  fraction: number;
  error: { code: string; message: string } | null;
  /** Why the file was skipped, for display. */
  skipReason: string | null;
  report: ConversionReport | null;
  outputBytes: number;
  attempts: number;
  startedAt: number;
  finishedAt: number;
}

export type Phase = 'empty' | 'scanning' | 'ready' | 'running' | 'paused' | 'cancelling' | 'finished' | 'cancelled';
export type PauseReason = 'user' | 'permission' | 'disk-full';

export interface PlanSummary {
  directories: number;
  /** Inputs that will be converted (written or replaced). */
  toConvert: number;
  /** Inputs whose JPEG already exists. */
  alreadyConverted: number;
  /** Inputs whose existing JPEG will be overwritten. */
  replacing: number;
  /** Outputs that got a disambiguated name (collisions, keep-both). */
  renamed: number;
  /** Other files in the folder(s) (existing JPEGs, sidecars, ...). */
  ignored: number;
  totalInputBytes: number;
}

export interface Stats {
  total: number;
  done: number;
  failed: number;
  skipped: number;
  /** Not yet finished (queued or in progress). */
  remaining: number;
  active: number;
  /** Megapixels per second over the recent window. */
  mpPerSecond: number | null;
  filesPerMinute: number | null;
  /** Seconds until done, from input bytes throughput. */
  etaSeconds: number | null;
  inputBytesDone: number;
  outputBytesDone: number;
  /** Input bytes of everything still to do. */
  inputBytesRemaining: number;
  /** Fraction 0–1 of work (by input bytes) finished. */
  progress: number;
  avgSsimulacra2: number | null;
  avgPsnr: number | null;
  measured: number;
  warnings: number;
  elapsedMs: number;
}

export interface ControllerDeps {
  createWorker: () => ConvertWorker;
  poolSize: () => number;
  now?: () => number;
}

interface Completion {
  t: number;
  bytes: number;
  mp: number;
}

const THROUGHPUT_WINDOW_MS = 60_000;

export class BatchController {
  phase: Phase = 'empty';
  pauseReason: PauseReason | null = null;
  adapter: DirectoryAdapter | null = null;
  items: BatchItem[] = [];
  summary: PlanSummary | null = null;
  /** Problems not tied to one file (scan failed, cleanup failed). */
  notice: string | null = null;
  /** Leftover partial files removed at the start of the last run. */
  removedPartials = 0;
  /** Bumped on every change; views compare it to skip work. */
  version = 0;

  private policy: ExistingPolicy = 'skip';
  private recursive = false;
  private dirs: DirPath[] = [];
  private settings: Settings | null = null;
  private queue: number[] = [];
  private pool: WorkerPool<BatchItem> | null = null;
  private completions: Completion[] = [];
  private windowStart = 0;
  private runStartedAt = 0;
  private activeMsBeforePause = 0;
  private scanToken = 0;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(private readonly deps: ControllerDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.version += 1;
    for (const l of this.listeners) l();
  }

  get isBusy(): boolean {
    return this.phase === 'running' || this.phase === 'paused' || this.phase === 'cancelling';
  }

  // ---------------------------------------------------------------- scan

  /** Open a folder and plan the batch. */
  async open(adapter: DirectoryAdapter, prefs: Pick<Prefs, 'existingPolicy' | 'recursive'>): Promise<void> {
    if (this.isBusy) throw new Error('A batch is running.');
    this.adapter = adapter;
    await this.rescan(prefs);
  }

  /** Re-enumerate and re-plan (preferences changed, or starting again). */
  async rescan(prefs: Pick<Prefs, 'existingPolicy' | 'recursive'>): Promise<void> {
    const adapter = this.adapter;
    if (!adapter || this.isBusy) return;
    this.policy = prefs.existingPolicy;
    this.recursive = prefs.recursive;
    const token = ++this.scanToken;
    this.phase = 'scanning';
    this.notice = null;
    this.items = [];
    this.summary = null;
    this.changed();
    try {
      const listings = await adapter.enumerate(this.recursive);
      if (token !== this.scanToken) return;
      const items: BatchItem[] = [];
      const summary: PlanSummary = {
        directories: listings.length,
        toConvert: 0,
        alreadyConverted: 0,
        replacing: 0,
        renamed: 0,
        ignored: 0,
        totalInputBytes: 0,
      };
      for (const l of listings) {
        const planned = plan(l.names, this.policy);
        summary.ignored += l.names.filter((n) => !isInput(n)).length;
        for (const p of planned) {
          const bytes = l.sizes.get(p.input) ?? 0;
          const plain = `${p.input.slice(0, p.input.lastIndexOf('.'))}.jpg`;
          if (p.action === 'skip') summary.alreadyConverted += 1;
          else {
            summary.toConvert += 1;
            summary.totalInputBytes += bytes;
            if (p.action === 'replace') summary.replacing += 1;
            if (p.output !== plain) summary.renamed += 1;
          }
          items.push({
            id: items.length,
            dir: l.path,
            input: p.input,
            output: p.output,
            action: p.action,
            inputBytes: bytes,
            status: p.action === 'skip' ? 'skipped' : 'queued',
            stage: -1,
            fraction: 0,
            error: null,
            skipReason: p.action === 'skip' ? 'JPEG already exists' : null,
            report: null,
            outputBytes: 0,
            attempts: 0,
            startedAt: 0,
            finishedAt: 0,
          });
        }
      }
      this.dirs = listings.map((l) => l.path);
      this.items = items;
      this.summary = summary;
      this.phase = 'ready';
    } catch (e) {
      if (token !== this.scanToken) return;
      const err = classifyFsError(e);
      this.phase = 'empty';
      this.notice =
        err.kind === 'permission'
          ? 'The browser did not allow reading this folder. Choose it again and allow access.'
          : `The folder could not be read: ${err.message}`;
    }
    this.changed();
  }

  /** Forget the folder. */
  close(): void {
    if (this.isBusy) return;
    this.scanToken += 1;
    this.adapter = null;
    this.items = [];
    this.summary = null;
    this.notice = null;
    this.phase = 'empty';
    this.changed();
  }

  // ---------------------------------------------------------------- run

  /**
   * Start converting with these settings. Call directly from the click
   * handler: re-requesting folder access needs the user gesture.
   */
  async start(settings: Settings): Promise<void> {
    const adapter = this.adapter;
    if (!adapter || (this.phase !== 'ready' && this.phase !== 'finished')) return;
    const granted = await adapter.requestAccess();
    if (!granted) {
      this.notice = 'PixelPareto needs permission to write into the folder. Click Start again and allow editing.';
      this.changed();
      return;
    }
    this.settings = toWireSettings(settings);
    this.notice = null;
    this.queue = this.items.filter((i) => i.status === 'queued').map((i) => i.id);
    this.completions = [];
    this.runStartedAt = this.now();
    this.windowStart = this.runStartedAt;
    this.activeMsBeforePause = 0;
    this.phase = 'running';
    this.pauseReason = null;
    this.changed();

    try {
      this.removedPartials = await adapter.removePartials(this.dirs);
    } catch (e) {
      const err = classifyFsError(e);
      if (err.kind === 'permission') {
        this.pauseFor('permission');
        return;
      }
      this.notice = `Leftover temporary files could not be removed: ${err.message}`;
    }
    this.ensurePool().pump();
  }

  private ensurePool(): WorkerPool<BatchItem> {
    if (!this.pool) {
      this.pool = new WorkerPool<BatchItem>({
        size: this.deps.poolSize(),
        createWorker: this.deps.createWorker,
        next: () => this.nextItem(),
        run: (item, worker, signal) => this.process(item, worker, signal),
        onDrain: () => this.onDrain(),
      });
    } else {
      this.pool.resize(this.deps.poolSize());
    }
    return this.pool;
  }

  /** Apply a changed worker count to a running batch. */
  resizePool(): void {
    this.pool?.resize(this.deps.poolSize());
  }

  private nextItem(): BatchItem | undefined {
    if (this.phase !== 'running') return undefined;
    for (;;) {
      const id = this.queue.shift();
      if (id === undefined) return undefined;
      const item = this.items[id];
      if (item && item.status === 'queued') return item;
    }
  }

  private onDrain(): void {
    if (this.phase === 'running' && this.queue.length === 0) {
      this.phase = 'finished';
      this.activeMsBeforePause += this.now() - this.runStartedAt;
      this.pool?.releaseIdle();
      this.changed();
    }
  }

  private async process(item: BatchItem, worker: ConvertWorker, signal: AbortSignal): Promise<void> {
    const adapter = this.adapter;
    const settings = this.settings;
    if (!adapter || !settings) return;
    item.status = 'reading';
    item.stage = -1;
    item.fraction = 0;
    item.error = null;
    item.attempts += 1;
    item.startedAt = this.now();
    this.changed();

    let file: File;
    try {
      if (item.action === 'write' && (await adapter.exists(item.dir, item.output))) {
        this.finishSkipped(item, 'A file with this name appeared after the folder was scanned');
        return;
      }
      file = await adapter.getFile(item.dir, item.input);
    } catch (e) {
      if (signal.aborted) return;
      this.onFsError(item, classifyFsError(e), 'read');
      return;
    }
    if (signal.aborted) return;

    item.status = 'converting';
    item.stage = 0;
    this.changed();
    const outcome = await worker.convert({ name: item.input, input: file, settings }, (stage, fraction) => {
      if (item.status !== 'converting') return;
      item.stage = stage;
      item.fraction = fraction;
      this.changed();
    });
    if (signal.aborted) return;
    if (!outcome.ok) {
      this.finishFailed(item, outcome.code, outcome.message);
      return;
    }

    item.status = 'writing';
    item.stage = -1;
    this.changed();
    try {
      await adapter.writeOutput(item.dir, item.output, outcome.jpeg, {
        replace: item.action === 'replace',
        signal,
      });
    } catch (e) {
      if (signal.aborted) return;
      const err = classifyFsError(e);
      if (err.kind === 'exists') {
        this.finishSkipped(item, 'A file with this name appeared after the folder was scanned');
        return;
      }
      this.onFsError(item, err, 'write');
      return;
    }
    if (signal.aborted) return;
    item.status = 'done';
    item.report = outcome.report;
    item.outputBytes = outcome.jpeg.byteLength;
    item.finishedAt = this.now();
    const r = outcome.report;
    this.completions.push({
      t: item.finishedAt,
      bytes: item.inputBytes,
      mp: (r.output.width * r.output.height) / 1e6,
    });
    this.changed();
  }

  private finishFailed(item: BatchItem, code: string, message: string): void {
    item.status = 'failed';
    item.stage = -1;
    item.error = { code, message };
    item.finishedAt = this.now();
    this.changed();
  }

  private finishSkipped(item: BatchItem, reason: string): void {
    item.status = 'skipped';
    item.stage = -1;
    item.skipReason = reason;
    item.finishedAt = this.now();
    this.changed();
  }

  private onFsError(item: BatchItem, err: FsError, during: 'read' | 'write'): void {
    if (err.kind === 'permission' || err.kind === 'disk-full') {
      // Not this file's fault: put it back and stop dispatching.
      item.status = 'queued';
      item.stage = -1;
      item.attempts -= 1;
      this.queue.unshift(item.id);
      this.pauseFor(err.kind);
      return;
    }
    const code = err.kind === 'not-found' ? 'not-found' : during === 'read' ? 'read-failed' : 'write-failed';
    const message =
      err.kind === 'not-found'
        ? during === 'read'
          ? 'The file was moved or deleted after the folder was scanned.'
          : 'The folder was moved or deleted.'
        : err.message;
    this.finishFailed(item, code, message);
  }

  private pauseFor(reason: PauseReason): void {
    if (this.phase === 'running') {
      this.activeMsBeforePause += this.now() - this.runStartedAt;
    }
    if (this.phase === 'running' || this.phase === 'paused') {
      this.phase = 'paused';
      // A permission or disk problem outranks a user pause.
      if (this.pauseReason === null || this.pauseReason === 'user' || reason !== 'user') this.pauseReason = reason;
    }
    this.pool?.pause();
    this.changed();
  }

  pause(): void {
    if (this.phase === 'running') this.pauseFor('user');
  }

  /** Resume; for a permission pause call from a click handler (re-requests access). */
  async resume(): Promise<void> {
    if (this.phase !== 'paused' || !this.adapter) return;
    if (this.pauseReason === 'permission') {
      const ok = await this.adapter.requestAccess();
      if (!ok) {
        this.notice = 'Access to the folder was not granted.';
        this.changed();
        return;
      }
    }
    this.notice = null;
    this.phase = 'running';
    this.pauseReason = null;
    this.runStartedAt = this.now();
    this.windowStart = this.runStartedAt;
    this.completions = [];
    this.changed();
    this.ensurePool().resume();
  }

  /**
   * Stop now: terminate workers, discard in-flight results, remove partial
   * files. Files already written stay; a new run skips them.
   */
  async cancel(): Promise<void> {
    if (!this.isBusy || this.phase === 'cancelling') return;
    if (this.phase === 'running') this.activeMsBeforePause += this.now() - this.runStartedAt;
    this.phase = 'cancelling';
    this.changed();
    const pool = this.pool;
    this.pool = null;
    this.queue = [];
    if (pool) {
      pool.pause();
      await pool.cancel();
      pool.dispose();
    }
    for (const item of this.items) {
      if (item.status === 'reading' || item.status === 'converting' || item.status === 'writing') {
        item.status = 'queued';
        item.stage = -1;
        item.fraction = 0;
      }
    }
    try {
      await this.adapter?.removePartials(this.dirs);
    } catch {
      // Best effort; the next run removes them too.
    }
    this.phase = 'cancelled';
    this.pauseReason = null;
    this.changed();
  }

  /** Queue failed files again (same settings) and run them. */
  retryFailed(): void {
    const failed = this.items.filter((i) => i.status === 'failed');
    if (failed.length === 0 || !(this.phase === 'finished' || this.phase === 'paused')) return;
    for (const i of failed) {
      i.status = 'queued';
      i.error = null;
      i.fraction = 0;
      this.queue.push(i.id);
    }
    if (this.phase === 'finished') {
      this.phase = 'running';
      this.runStartedAt = this.now();
      this.windowStart = this.runStartedAt;
      this.completions = [];
      this.changed();
      this.ensurePool().pump();
    } else {
      this.changed();
    }
  }

  /** Release all workers (page unload, folder closed). */
  dispose(): void {
    this.pool?.dispose();
    this.pool = null;
  }

  // ---------------------------------------------------------------- stats

  stats(): Stats {
    const now = this.now();
    let done = 0;
    let failed = 0;
    let skipped = 0;
    let active = 0;
    let inputBytesDone = 0;
    let outputBytesDone = 0;
    let remainingBytes = 0;
    let finishedBytes = 0;
    let workBytes = 0;
    let ssimSum = 0;
    let psnrSum = 0;
    let psnrN = 0;
    let measured = 0;
    let warnings = 0;
    for (const i of this.items) {
      if (i.action !== 'skip') workBytes += i.inputBytes;
      switch (i.status) {
        case 'done': {
          done += 1;
          inputBytesDone += i.inputBytes;
          outputBytesDone += i.outputBytes;
          finishedBytes += i.inputBytes;
          const m = i.report?.metrics;
          if (m) {
            measured += 1;
            ssimSum += m.ssimulacra2;
            if (m.psnr !== null && Number.isFinite(m.psnr)) {
              psnrSum += m.psnr;
              psnrN += 1;
            }
          }
          if (reportWarnings(i.report).length > 0) warnings += 1;
          break;
        }
        case 'failed':
          failed += 1;
          if (i.action !== 'skip') finishedBytes += i.inputBytes;
          break;
        case 'skipped':
          skipped += 1;
          if (i.action !== 'skip') finishedBytes += i.inputBytes;
          break;
        case 'queued':
          remainingBytes += i.inputBytes;
          break;
        default:
          active += 1;
          remainingBytes += i.inputBytes * (1 - Math.min(1, Math.max(0, itemProgress(i))));
          finishedBytes += i.inputBytes * Math.min(1, Math.max(0, itemProgress(i)));
      }
    }
    const total = this.items.length;
    const remaining = total - done - failed - skipped;

    // Sliding window throughput.
    const from = Math.max(this.windowStart, now - THROUGHPUT_WINDOW_MS);
    const recent = this.completions.filter((c) => c.t >= from);
    const span = Math.min(now - this.windowStart, THROUGHPUT_WINDOW_MS) / 1000;
    const running = this.phase === 'running';
    let mpPerSecond: number | null = null;
    let filesPerMinute: number | null = null;
    let etaSeconds: number | null = null;
    if (recent.length > 0 && span > 0) {
      mpPerSecond = recent.reduce((a, c) => a + c.mp, 0) / span;
      filesPerMinute = (recent.length / span) * 60;
      const bytesPerSecond = recent.reduce((a, c) => a + c.bytes, 0) / span;
      if (running && bytesPerSecond > 0) etaSeconds = remainingBytes / bytesPerSecond;
    }
    const elapsedMs = this.activeMsBeforePause + (running ? now - this.runStartedAt : 0);
    return {
      total,
      done,
      failed,
      skipped,
      remaining,
      active,
      mpPerSecond,
      filesPerMinute,
      etaSeconds,
      inputBytesDone,
      outputBytesDone,
      inputBytesRemaining: remainingBytes,
      progress: workBytes > 0 ? Math.min(1, finishedBytes / workBytes) : remaining === 0 ? 1 : 0,
      avgSsimulacra2: measured > 0 ? ssimSum / measured : null,
      avgPsnr: psnrN > 0 ? psnrSum / psnrN : null,
      measured,
      warnings,
      elapsedMs,
    };
  }
}

/** Warnings to show for a finished file, including an unreached quality target. */
export function reportWarnings(r: ConversionReport | null): string[] {
  if (!r) return [];
  const out = [...r.warnings];
  const t = r.target;
  if (t && !t.reached) {
    const best = r.metrics ? ` (the chosen JPEG scores ${r.metrics.ssimulacra2.toFixed(1)})` : '';
    out.push(`Target SSIMULACRA2 ${t.target} was not reached${best}.`);
  }
  return out;
}

/** Rough 0–1 progress of one file across reading, the pipeline stages and writing. */
export function itemProgress(i: BatchItem): number {
  switch (i.status) {
    case 'queued':
      return 0;
    case 'reading':
      return 0.02;
    case 'converting': {
      // Weights per stage (decode, color, encode, metadata, measure) without measurement.
      const starts = [0.05, 0.25, 0.3, 0.9, 0.92];
      const widths = [0.2, 0.05, 0.6, 0.02, 0.05];
      const s = Math.max(0, Math.min(4, i.stage));
      return (starts[s] ?? 0) + (widths[s] ?? 0) * i.fraction;
    }
    case 'writing':
      return 0.97;
    default:
      return 1;
  }
}
