/**
 * Batch controller: scan → plan → convert, with a per-file state machine
 *
 *   queued → reading → converting(stage, fraction) → writing → done
 *                                                            ↘ skipped | failed(code, message)
 *
 * and batch-level start/pause/resume/cancel/continue/retry. UI-agnostic: the
 * view subscribes and renders from the public fields and `stats()`.
 *
 * Rules:
 * - Snapshot: the folder is enumerated once per plan; JPEGs created during a
 *   run are never inputs.
 * - A plan records the options it was made with; Start refuses a stale plan.
 * - Every run has an ID, set synchronously when it starts. Continuations of
 *   an older run (after an await) have no authority and are ignored.
 * - One batch at a time across tabs (Web Lock), so two tabs of this app
 *   never write into the same folder concurrently.
 * - Once a JPEG's publication started, a success is recorded even if the
 *   user cancels meanwhile; Cancel waits for it.
 */

import { classifyFsError, type DirectoryAdapter, type DirPath, type FsError, isAbort } from '../fs/types';
import type { Settings } from '../settings/model';
import { toWireSettings } from '../settings/model';
import type { ConvertOutcome, ConvertWorker } from '../worker/client';
import type { ConversionReport } from '../worker/protocol';
import { readImageInfo } from './dimensions';
import { estimateJobBytes, isMeasured } from './memory';
import { type ExistingPolicy, isInput, key, plan } from './naming';
import { WorkerPool } from './pool';

export type ItemStatus = 'queued' | 'reading' | 'converting' | 'writing' | 'done' | 'skipped' | 'failed';

export interface BatchItem {
  readonly id: number;
  readonly dir: DirPath;
  readonly input: string;
  readonly output: string;
  readonly action: 'write' | 'replace' | 'skip';
  /** The existing output is an empty (0-byte) leftover that will be replaced. */
  readonly emptyLeftover: boolean;
  /** Download mode: the suggested file name (unique across subfolders). */
  readonly downloadName: string;
  /** Size at scan time (0 when unknown). */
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

export type Phase =
  'empty' | 'scanning' | 'ready' | 'starting' | 'running' | 'paused' | 'cancelling' | 'finished' | 'cancelled';
export type PauseReason = 'user' | 'permission' | 'disk-full';

export interface PlanOptions {
  existingPolicy: ExistingPolicy;
  recursive: boolean;
}

export interface PlanSummary {
  directories: number;
  /** Inputs that will be converted (written or replaced). */
  toConvert: number;
  /** Inputs whose JPEG already exists. */
  alreadyConverted: number;
  /** Inputs whose existing JPEG will be overwritten. */
  replacing: number;
  /** Existing 0-byte JPEGs (interrupted writes) that will be replaced. */
  emptyLeftovers: number;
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
  /** Input bytes of everything still to do (scan-time sizes). */
  inputBytesRemaining: number;
  /** Fraction 0–1 of work (by input bytes) finished. */
  progress: number;
  avgSsimulacra2: number | null;
  avgPsnr: number | null;
  measured: number;
  warnings: number;
  elapsedMs: number;
}

/** Resolves with a release function, or null when another tab holds the lock. */
export type LockFn = () => Promise<(() => void) | null>;

export interface ControllerDeps {
  createWorker: () => ConvertWorker;
  /** Most files converted at once (read when a run starts and on resizePool()). */
  poolSize: () => number;
  /** Peak WASM memory all running conversions together may need. Default: unlimited. */
  budgetBytes?: number;
  now?: () => number;
  acquireLock?: LockFn;
}

export const LOCK_NAME = 'pixelpareto-batch';

/** One active batch per origin, via the Web Locks API (if available). */
export function webLock(): Promise<(() => void) | null> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return Promise.resolve(() => undefined);
  return new Promise((resolve) => {
    locks
      .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(() => resolve(() => undefined));
  });
}

interface Completion {
  t: number;
  bytes: number;
  mp: number;
}

const THROUGHPUT_WINDOW_MS = 60_000;

/** Queued files whose dimensions are read ahead of dispatch. */
const DIMENSIONS_LOOKAHEAD = 4;

/**
 * Estimated peak WASM memory of converting this file, from its header and
 * current size (it may have changed since the scan). Unknown dimensions
 * (unreadable header): Infinity, so the file runs alone.
 */
async function estimateFile(adapter: DirectoryAdapter, item: BatchItem, measured: boolean): Promise<number> {
  try {
    const file = await adapter.getFile(item.dir, item.input);
    const info = await readImageInfo(file);
    return info ? estimateJobBytes(info.pixels, measured, file.size, info.alpha) : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export class BatchController {
  phase: Phase = 'empty';
  pauseReason: PauseReason | null = null;
  adapter: DirectoryAdapter | null = null;
  items: BatchItem[] = [];
  summary: PlanSummary | null = null;
  /** Identity of the current plan; changes with every scan. */
  planId = 0;
  /** Options the current plan was made with. */
  planOptions: PlanOptions | null = null;
  /** Problems not tied to one file (scan failed, another tab busy, ...). */
  notice: string | null = null;
  /** Temporary files that could not be removed (shown in the summary). */
  cleanupProblems: string[] = [];
  /** Bumped on every change; views compare it to skip work. */
  version = 0;

  private runId = 0;
  private dirs: DirPath[] = [];
  /** Settings of the current run (Continue and Retry reuse them). */
  private runSettings: Settings | null = null;
  private queue: number[] = [];
  /** Estimated memory per file, from headers read shortly before dispatch (an object while reading), per run. */
  private costs = new Map<number, number | object>();
  private pool: WorkerPool<BatchItem> | null = null;
  private releaseLock: (() => void) | null = null;
  private completions: Completion[] = [];
  private clockStartedAt: number | null = null;
  private clockAccumulated = 0;
  private scanToken = 0;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly acquireLock: LockFn;

  constructor(private readonly deps: ControllerDeps) {
    this.now = deps.now ?? (() => performance.now());
    this.acquireLock = deps.acquireLock ?? webLock;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.version += 1;
    for (const l of this.listeners) l();
  }

  /** Report a notice (shown above the batch). */
  setNotice(text: string | null): void {
    this.notice = text;
    this.changed();
  }

  get isBusy(): boolean {
    return (
      this.phase === 'starting' || this.phase === 'running' || this.phase === 'paused' || this.phase === 'cancelling'
    );
  }

  /** Does the current plan reflect these options? */
  planMatches(prefs: PlanOptions): boolean {
    return (
      this.planOptions !== null &&
      this.planOptions.existingPolicy === prefs.existingPolicy &&
      this.planOptions.recursive === prefs.recursive
    );
  }

  // ---------------------------------------------------------------- scan

  /** Open a folder and plan the batch. */
  async open(adapter: DirectoryAdapter, prefs: PlanOptions): Promise<void> {
    if (this.isBusy) throw new Error('A batch is running.');
    this.adapter = adapter;
    // Another folder: the old plan must not stay on screen while it is read.
    this.items = [];
    this.summary = null;
    this.dirs = [];
    await this.rescan(prefs);
  }

  /** Re-enumerate and re-plan. Supersedes any scan in progress. */
  async rescan(prefs: PlanOptions): Promise<void> {
    const adapter = this.adapter;
    if (!adapter || this.isBusy) return;
    const options: PlanOptions = { existingPolicy: prefs.existingPolicy, recursive: prefs.recursive };
    const token = ++this.scanToken;
    // Re-planning an active plan (changed options) keeps it visible until the
    // new one replaces it (no flash back to the folder picker); planOptions =
    // null makes planMatches refuse it meanwhile. After a run ("Check folder
    // again") or from open(), the old plan must not stay on screen.
    if (this.phase !== 'ready' && this.phase !== 'scanning') {
      this.items = [];
      this.summary = null;
      this.dirs = [];
    }
    this.phase = 'scanning';
    this.notice = null;
    this.cleanupProblems = [];
    this.planOptions = null;
    this.planId += 1;
    this.changed();
    try {
      const listings = await adapter.enumerate(options.recursive);
      if (token !== this.scanToken || this.adapter !== adapter) return;
      const { items, summary } = this.buildPlan(adapter, listings, options);
      this.dirs = listings.map((l) => l.path);
      this.items = items;
      this.summary = summary;
      this.planOptions = options;
      this.phase = 'ready';
    } catch (e) {
      if (token !== this.scanToken || this.adapter !== adapter) return;
      const err = classifyFsError(e);
      this.items = [];
      this.summary = null;
      this.dirs = [];
      this.phase = 'empty';
      this.notice =
        err.kind === 'permission'
          ? 'The browser did not allow reading this folder. Choose it again and allow access.'
          : `The folder could not be read: ${err.message}`;
    }
    this.planId += 1;
    this.changed();
  }

  private buildPlan(
    adapter: DirectoryAdapter,
    listings: Awaited<ReturnType<DirectoryAdapter['enumerate']>>,
    options: PlanOptions,
  ): { items: BatchItem[]; summary: PlanSummary } {
    const items: BatchItem[] = [];
    const summary: PlanSummary = {
      directories: listings.length,
      toConvert: 0,
      alreadyConverted: 0,
      replacing: 0,
      emptyLeftovers: 0,
      renamed: 0,
      ignored: 0,
      totalInputBytes: 0,
    };
    for (const l of listings) {
      const planned = plan(l.names, options.existingPolicy, l.dirs);
      summary.ignored += l.names.filter((n) => !isInput(n)).length;
      for (const p of planned) {
        const bytes = l.sizes.get(p.input) ?? 0;
        const plain = `${p.input.slice(0, p.input.lastIndexOf('.'))}.jpg`;
        // An existing 0-byte JPEG is an interrupted write, not a conversion.
        const emptyLeftover = p.action === 'skip' && l.sizes.get(p.output) === 0;
        const action = emptyLeftover ? 'replace' : p.action;
        if (action === 'skip') summary.alreadyConverted += 1;
        else {
          summary.toConvert += 1;
          summary.totalInputBytes += bytes;
          if (emptyLeftover) summary.emptyLeftovers += 1;
          else if (action === 'replace') summary.replacing += 1;
          if (p.output !== plain) summary.renamed += 1;
        }
        items.push({
          id: items.length,
          dir: l.path,
          input: p.input,
          output: p.output,
          action,
          emptyLeftover,
          downloadName: p.output,
          inputBytes: bytes,
          status: action === 'skip' ? 'skipped' : 'queued',
          stage: -1,
          fraction: 0,
          error: null,
          skipReason: action === 'skip' ? 'JPEG already exists' : null,
          report: null,
          outputBytes: 0,
          attempts: 0,
          startedAt: 0,
          finishedAt: 0,
        });
      }
    }
    if (!adapter.writesInPlace) assignDownloadNames(items);
    return { items, summary };
  }

  /** Forget the folder. */
  close(): void {
    if (this.isBusy) return;
    this.scanToken += 1;
    this.adapter = null;
    this.items = [];
    this.summary = null;
    this.planOptions = null;
    this.planId += 1;
    this.notice = null;
    this.phase = 'empty';
    this.changed();
  }

  // ---------------------------------------------------------------- run

  /**
   * Start the planned batch with these settings. Call directly from the
   * click handler (re-requesting folder access needs the user gesture).
   * Returns false (and does nothing) when the plan does not match `prefs`.
   */
  start(settings: Settings, prefs: PlanOptions): boolean {
    if (!this.adapter || this.phase !== 'ready') return false;
    if (!this.planMatches(prefs)) return false;
    this.runSettings = toWireSettings(settings);
    this.queue = this.items.filter((i) => i.status === 'queued').map((i) => i.id);
    this.completions = [];
    this.clockAccumulated = 0;
    void this.begin('ready', true);
    return true;
  }

  /** Continue a cancelled run: its remaining files, original plan and settings. */
  continueRun(): void {
    if (!this.adapter || this.phase !== 'cancelled' || !this.runSettings) return;
    this.queue = this.items.filter((i) => i.status === 'queued').map((i) => i.id);
    void this.begin('cancelled', false);
  }

  /** Queue failed files again (same settings as their run) and run them. */
  retryFailed(): void {
    if (this.phase !== 'finished' && this.phase !== 'paused') return;
    const failed = this.items
      .filter((i) => i.status === 'failed')
      .map((item) => ({ item, error: item.error, fraction: item.fraction }));
    if (!failed.length) return;
    const queueLength = this.queue.length;
    for (const { item } of failed) {
      item.status = 'queued';
      item.error = null;
      item.fraction = 0;
      this.queue.push(item.id);
      this.costs.delete(item.id); // the file may have been fixed: read its header again
    }
    if (this.phase === 'paused') {
      this.changed();
      return;
    }
    void this.begin('finished', false, () => {
      this.queue.length = queueLength;
      for (const { item, error, fraction } of failed) {
        item.status = 'failed';
        item.error = error;
        item.fraction = fraction;
      }
    });
  }

  /**
   * Common start path. The run ID and the 'starting' phase are set before
   * the first await; every continuation re-checks them.
   */
  private async begin(previous: Phase, cleanStale: boolean, rollback?: () => void): Promise<void> {
    const adapter = this.adapter as DirectoryAdapter;
    const run = ++this.runId;
    // Files can change between runs: read their headers again.
    this.costs.clear();
    this.phase = 'starting';
    this.pauseReason = null;
    this.notice = null;
    this.cleanupProblems = [];
    this.changed();
    const stale = () => run !== this.runId || this.phase !== 'starting' || this.adapter !== adapter;
    const backTo = (notice: string) => {
      rollback?.();
      this.phase = previous;
      this.notice = notice;
      this.changed();
    };

    // Ask for access first: it must happen within the click's user activation.
    const granted = await adapter.requestAccess();
    if (stale()) return;
    if (!granted) {
      backTo('PixelPareto needs permission to edit the folder. Try again and allow editing.');
      return;
    }
    const release = await this.acquireLock();
    if (stale()) {
      release?.();
      return;
    }
    if (!release) {
      backTo('Another PixelPareto tab is converting right now. Wait for it to finish or cancel it, then start here.');
      return;
    }
    this.releaseLock = release;

    if (cleanStale) {
      try {
        const r = await adapter.removeStalePartials(this.dirs, Date.now());
        if (stale()) return;
        if (r.failed.length)
          this.cleanupProblems.push(...r.failed.map((f) => `Could not remove old temporary file ${f}`));
      } catch (e) {
        if (stale()) return;
        const err = classifyFsError(e);
        if (err.kind === 'permission') {
          this.unlock();
          backTo('The browser did not allow changes in this folder. Press Start again and allow editing.');
          return;
        }
        this.cleanupProblems.push(`Old temporary files could not be checked: ${err.message}`);
      }
    }
    this.phase = 'running';
    this.startClock();
    this.changed();
    this.ensurePool().resume();
  }

  private unlock(): void {
    this.releaseLock?.();
    this.releaseLock = null;
  }

  private ensurePool(): WorkerPool<BatchItem> {
    const size = this.deps.poolSize();
    if (!this.pool) {
      this.pool = new WorkerPool<BatchItem>({
        size,
        budgetBytes: this.deps.budgetBytes,
        cost: (item) => {
          const cost = this.costs.get(item.id);
          return typeof cost === 'number' ? cost : Number.POSITIVE_INFINITY;
        },
        createWorker: this.deps.createWorker,
        next: (fits) => this.nextItem(fits),
        run: (item, worker, signal) => this.process(item, worker, signal),
        onDrain: () => this.onDrain(),
        onError: (item, e) => {
          this.finishFailed(
            item,
            'worker-failed',
            `The conversion worker failed: ${String((e as Error)?.message ?? e)}`,
          );
        },
      });
    } else {
      this.pool.resize(size);
    }
    return this.pool;
  }

  /** Apply a changed worker count to a running batch. */
  resizePool(): void {
    this.pool?.resize(this.deps.poolSize());
  }

  /**
   * The next queued file, once its dimensions are known and it fits the
   * memory budget. Header reads run a few files ahead; the pool is pumped
   * again when one settles. A file that does not fit stays at the head of
   * the queue, so nothing overtakes it.
   */
  private nextItem(fits: (cost: number) => boolean): BatchItem | undefined {
    if (this.phase !== 'running') return undefined;
    for (;;) {
      const id = this.queue[0];
      if (id === undefined) return undefined;
      const item = this.items[id];
      if (item && item.status === 'queued') break;
      this.queue.shift();
    }
    this.probeAhead();
    const id = this.queue[0] as number;
    const cost = this.costs.get(id);
    if (typeof cost !== 'number' || !fits(cost)) return undefined;
    this.queue.shift();
    return this.items[id];
  }

  private probeAhead(): void {
    const adapter = this.adapter;
    const settings = this.runSettings;
    if (!adapter || !settings) return;
    const run = this.runId;
    for (const id of this.queue.slice(0, DIMENSIONS_LOOKAHEAD)) {
      const item = this.items[id];
      if (item?.status !== 'queued' || this.costs.has(id)) continue;
      const reading = {}; // marks this read; a newer read or a cleared entry replaces it
      this.costs.set(id, reading);
      void estimateFile(adapter, item, isMeasured(settings)).then((cost) => {
        // Ignore reads of an older run, or ones whose entry was cleared or re-read meanwhile (resume, retry).
        if (run !== this.runId || this.costs.get(id) !== reading) return;
        this.costs.set(id, cost);
        if (this.phase === 'running') this.pool?.pump();
      });
    }
  }

  private onDrain(): void {
    if (this.phase === 'paused') this.stopClock();
    if (this.phase === 'running' && this.queue.length === 0) {
      this.phase = 'finished';
      this.stopClock();
      this.unlock();
      this.changed();
    }
  }

  private async process(item: BatchItem, worker: ConvertWorker, signal: AbortSignal): Promise<void> {
    const adapter = this.adapter;
    const settings = this.runSettings;
    if (!adapter || !settings || signal.aborted) return;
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
        if (signal.aborted) return;
        this.finishSkipped(item, 'A file with this name appeared after the folder was scanned');
        return;
      }
      if (signal.aborted) return;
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
    let outcome: ConvertOutcome;
    try {
      outcome = await worker.convert({ name: item.input, input: file, settings }, (stage, fraction) => {
        if (item.status !== 'converting') return;
        item.stage = stage;
        item.fraction = fraction;
        this.changed();
      });
    } catch (e) {
      if (signal.aborted) return;
      this.finishFailed(item, 'worker-failed', `The conversion worker failed: ${String((e as Error)?.message ?? e)}`);
      return;
    }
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
        expectEmpty: item.emptyLeftover,
        signal,
        downloadName: item.downloadName,
      });
    } catch (e) {
      // Aborted before publication: nothing was written; Cancel requeues it.
      if (signal.aborted && isAbort(e)) return;
      const err = classifyFsError(e);
      if (err.kind === 'exists') {
        this.finishSkipped(item, 'A file with this name appeared after the folder was scanned');
        return;
      }
      this.onFsError(item, err, 'write');
      return;
    }
    // Published: record it even if Cancel arrived meanwhile.
    const r = outcome.report;
    item.status = 'done';
    item.report = r;
    item.outputBytes = outcome.jpeg.byteLength;
    item.finishedAt = this.now();
    this.recordCompletion({
      t: item.finishedAt,
      bytes: r?.input?.bytes ?? item.inputBytes,
      mp: r?.output ? (r.output.width * r.output.height) / 1e6 : 0,
    });
    this.changed();
  }

  private recordCompletion(c: Completion): void {
    this.completions.push(c);
    const from = c.t - THROUGHPUT_WINDOW_MS;
    while (this.completions.length && (this.completions[0] as Completion).t < from) this.completions.shift();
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
    if (this.phase === 'running' || this.phase === 'paused') {
      this.phase = 'paused';
      // A permission or disk problem outranks a user pause.
      if (this.pauseReason === null || this.pauseReason === 'user' || reason !== 'user') this.pauseReason = reason;
      if ((this.pool?.inFlight ?? 0) === 0) this.stopClock();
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
    const run = this.runId;
    if (this.pauseReason === 'permission') {
      const ok = await this.adapter.requestAccess();
      if (run !== this.runId || this.phase !== 'paused') return;
      if (!ok) {
        this.notice = 'Access to the folder was not granted.';
        this.changed();
        return;
      }
      // Header reads failed without access; read the waiting files' headers again.
      for (const id of this.queue) this.costs.delete(id);
    }
    this.notice = null;
    this.phase = 'running';
    this.pauseReason = null;
    this.startClock();
    this.changed();
    this.ensurePool().resume();
  }

  /**
   * Stop now: terminate workers, discard unpublished results, remove our
   * partial files. JPEGs already published stay (and count as done).
   */
  async cancel(): Promise<void> {
    if (!(this.phase === 'running' || this.phase === 'paused')) return;
    const adapter = this.adapter;
    this.phase = 'cancelling';
    this.changed();
    const pool = this.pool;
    this.pool = null;
    this.queue = [];
    if (pool) {
      pool.pause();
      await pool.cancel(); // waits for in-flight publications to settle
      pool.dispose();
    }
    this.stopClock();
    for (const item of this.items) {
      if (item.status === 'reading' || item.status === 'converting' || item.status === 'writing') {
        item.status = 'queued';
        item.stage = -1;
        item.fraction = 0;
        item.attempts = Math.max(0, item.attempts - 1);
      }
    }
    try {
      const r = (await adapter?.removeOwnPartials()) ?? { removed: 0, failed: [] };
      for (const f of r.failed) this.cleanupProblems.push(`Could not remove temporary file ${f}`);
    } catch (e) {
      this.cleanupProblems.push(`Temporary files could not be removed: ${classifyFsError(e).message}`);
    }
    this.phase = 'cancelled';
    this.pauseReason = null;
    this.unlock();
    this.changed();
  }

  /** Release all workers and the lock (page unload, folder closed). */
  dispose(): void {
    this.pool?.dispose();
    this.pool = null;
    this.unlock();
  }

  // ---------------------------------------------------------------- stats

  private startClock(): void {
    this.clockStartedAt ??= this.now();
  }

  private stopClock(): void {
    if (this.clockStartedAt !== null) {
      this.clockAccumulated += this.now() - this.clockStartedAt;
      this.clockStartedAt = null;
    }
  }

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
          inputBytesDone += i.report?.input?.bytes ?? i.inputBytes;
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
        default: {
          active += 1;
          const p = Math.min(1, Math.max(0, itemProgress(i)));
          remainingBytes += i.inputBytes * (1 - p);
          finishedBytes += i.inputBytes * p;
        }
      }
    }
    const total = this.items.length;
    const remaining = total - done - failed - skipped;

    // Throughput over the last minute of wall-clock time.
    const recent = this.completions.filter((c) => c.t >= now - THROUGHPUT_WINDOW_MS);
    const first = recent[0];
    const elapsedMs = this.clockAccumulated + (this.clockStartedAt === null ? 0 : now - this.clockStartedAt);
    const span = Math.min(THROUGHPUT_WINDOW_MS, elapsedMs) / 1000;
    let mpPerSecond: number | null = null;
    let filesPerMinute: number | null = null;
    let etaSeconds: number | null = null;
    if (first && span > 0) {
      mpPerSecond = recent.reduce((a, c) => a + c.mp, 0) / span;
      filesPerMinute = (recent.length / span) * 60;
      const bytesPerSecond = recent.reduce((a, c) => a + c.bytes, 0) / span;
      if (this.phase === 'running' && bytesPerSecond > 0) etaSeconds = remainingBytes / bytesPerSecond;
    }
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

/**
 * Download mode flattens subfolders into one downloads folder: when the same
 * output name occurs in several directories, prefix those in subfolders with
 * their path ("day1_print.jpg").
 */
export function assignDownloadNames(items: BatchItem[]): void {
  const dirsByKey = new Map<string, Set<string>>();
  for (const i of items) {
    const k = key(i.output);
    let s = dirsByKey.get(k);
    if (!s) {
      s = new Set();
      dirsByKey.set(k, s);
    }
    s.add(i.dir.join('/'));
  }
  for (const i of items) {
    if (i.dir.length > 0 && (dirsByKey.get(key(i.output))?.size ?? 0) > 1) {
      (i as { downloadName: string }).downloadName = `${i.dir.join('_')}_${i.output}`;
    }
  }
  // Prefixed names can still collide ("a_b/x" vs "a/b/x", or a root file
  // already named "day1_print.jpg"): number duplicates so the name shown is
  // the name the browser saves.
  const used = new Set<string>();
  for (const i of items) {
    let name = i.downloadName;
    const dot = name.lastIndexOf('.');
    const [stemPart, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let n = 2; used.has(key(name)); n++) name = `${stemPart} (${n})${ext}`;
    used.add(key(name));
    (i as { downloadName: string }).downloadName = name;
  }
}

/** The core includes any missed quality target in the report warnings. */
export function reportWarnings(r: ConversionReport | null): string[] {
  return r?.warnings ?? [];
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
