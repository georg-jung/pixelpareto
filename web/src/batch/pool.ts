/**
 * Bounded worker pool with backpressure and memory-budgeted admission.
 *
 * The pool pulls the next job only when a worker slot is free, and the job
 * function reads its input only then, so at most `size` inputs and `size`
 * outputs are in memory. Pausing stops dispatching (in-flight jobs finish);
 * cancelling terminates all workers immediately.
 *
 * Memory: every job has an estimated peak (`cost`). A WASM instance never
 * gives memory back, so each worker holds its high-water mark until it is
 * terminated. A job starts only while the high-water marks of all workers
 * (with running jobs counted at max(high-water, cost)) stay within
 * `budgetBytes`. A job that does not fit waits at the head of the line (no
 * smaller job overtakes it, so it cannot starve); once nothing else runs it
 * starts alone, even if it exceeds the budget on its own (with a finite
 * budget, a cost of Infinity, for unknown dimensions, always runs alone). Workers that grew
 * far beyond what recent jobs needed are recycled after their job.
 * docs/decisions.md #11 ("Worker memory budget") has the reasoning.
 */

import type { ConvertWorker } from '../worker/client';

export interface PoolOptions<J> {
  /** Most jobs at once (cores, or the user's worker count). */
  size: number;
  /** Memory all workers together may hold. Default: unlimited. */
  budgetBytes?: number;
  /** Estimated peak WASM memory of a job on a fresh worker. Default: 0. */
  cost?: (job: J) => number;
  createWorker: () => ConvertWorker;
  /** The next job to run, or undefined when there is none right now. */
  next: () => J | undefined;
  /** Run one job on a worker. Must not throw for ordinary failures. */
  run: (job: J, worker: ConvertWorker, signal: AbortSignal) => Promise<void>;
  /**
   * Called whenever nothing is in flight any more (after a job or an empty
   * pump). A job may still be waiting (`hasWaiting`) while paused.
   */
  onDrain?: () => void;
  /**
   * A job could not run: the worker could not be created, or `run` threw
   * while not cancelled. The job is not retried automatically.
   */
  onError?: (job: J, error: unknown) => void;
}

/**
 * A worker is recycled when its high-water mark exceeds this many times the
 * typical job and more than its share (budget / size) of the budget.
 */
export const RECYCLE_FACTOR = 2;
/** Jobs whose costs define "typical" (median) for recycling. */
const RECENT_COSTS = 16;

interface Running {
  worker: ConvertWorker;
  /** Memory this job may hold: max(worker high-water, cost). */
  reserved: number;
  ctrl: AbortController;
  done: Promise<void>;
}

interface Pick {
  /** An idle worker to reuse, or null for a new one. */
  worker: ConvertWorker | null;
  /** Committed memory if the job starts on it. */
  total: number;
}

export class WorkerPool<J> {
  private size: number;
  private budget: number;
  private readonly idle: ConvertWorker[] = [];
  private readonly running = new Map<J, Running>();
  /** Known high-water mark of each live worker. */
  private readonly highWater = new Map<ConvertWorker, number>();
  private readonly recentCosts: number[] = [];
  /** A job taken from `next` that waits for memory. */
  private head: { job: J; cost: number } | null = null;
  private paused = false;
  private disposed = false;

  constructor(private readonly opts: PoolOptions<J>) {
    this.size = Math.max(1, Math.floor(opts.size));
    this.budget = opts.budgetBytes ?? Number.POSITIVE_INFINITY;
  }

  get inFlight(): number {
    return this.running.size;
  }

  /** A job was taken from `next` but has not started (waiting for memory, or paused). */
  get hasWaiting(): boolean {
    return this.head !== null;
  }

  /** Memory the live workers hold or may grow to (running jobs at their reservation). */
  get committedBytes(): number {
    let total = 0;
    // A finished conversion may already have reported more than was reserved (while its JPEG is written).
    for (const r of this.running.values()) total += Math.max(r.reserved, r.worker.memoryBytes ?? 0);
    for (const w of this.idle) total += this.hw(w);
    return total;
  }

  /** Start as many jobs as slots and memory allow. */
  pump(): void {
    if (this.disposed) return;
    while (!this.paused && this.running.size < this.size) {
      if (!this.head) {
        const job = this.opts.next();
        if (job === undefined) break;
        this.head = { job, cost: Math.max(0, this.opts.cost?.(job) ?? 0) };
      }
      const pick = this.admit(this.head.cost);
      if (!pick) break; // waits until a running job finishes
      const { job, cost } = this.head;
      this.head = null;
      this.start(job, cost, pick.worker);
    }
    if (this.running.size === 0) this.opts.onDrain?.();
  }

  private hw(worker: ConvertWorker): number {
    return this.highWater.get(worker) ?? 0;
  }

  /**
   * Choose a worker for a job of this cost, or null if it must wait.
   * Prefers the idle worker that already has room (smallest such), else the
   * largest idle one, else a new one; a grown idle worker is swapped for a
   * new one when only that makes the job fit. Other idle workers (largest
   * first) are terminated when that makes the job fit, or as many as
   * possible when it runs alone.
   */
  private admit(cost: number): Pick | null {
    let fits: ConvertWorker | null = null;
    let largest: ConvertWorker | null = null;
    for (const w of this.idle) {
      const h = this.hw(w);
      if (h >= cost && (!fits || h < this.hw(fits))) fits = w;
      if (!largest || h > this.hw(largest)) largest = w;
    }
    const committed = this.committedBytes;
    const plan = (worker: ConvertWorker | null) => {
      const hw = worker ? this.hw(worker) : 0;
      const total = committed - hw + Math.max(hw, cost);
      const others = this.idle.filter((w) => w !== worker).sort((a, b) => this.hw(b) - this.hw(a));
      let freed = 0;
      let n = 0;
      while (total - freed > this.budget && n < others.length) freed += this.hw(others[n++] as ConvertWorker);
      return { worker, retire: others.slice(0, n), total: total - freed };
    };
    let p = plan(fits ?? largest);
    // A grown idle worker can block a job that fits on a fresh one: retire it instead.
    if (p.total > this.budget && p.worker && this.hw(p.worker) > cost) {
      const fresh = plan(null);
      if (fresh.total <= this.budget) p = fresh;
    }
    if (p.total > this.budget && this.running.size > 0) return null;
    for (const w of p.retire) this.retire(w);
    return { worker: p.worker, total: p.total };
  }

  /** Terminate an idle worker and forget it. */
  private retire(worker: ConvertWorker): void {
    const i = this.idle.indexOf(worker);
    if (i >= 0) this.idle.splice(i, 1);
    this.highWater.delete(worker);
    worker.terminate();
  }

  private typicalCost(): number {
    const sorted = [...this.recentCosts].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  }

  private start(job: J, cost: number, reuse: ConvertWorker | null): void {
    let worker: ConvertWorker;
    if (reuse) {
      this.idle.splice(this.idle.indexOf(reuse), 1);
      worker = reuse;
    } else {
      try {
        worker = this.opts.createWorker();
      } catch (e) {
        this.opts.onError?.(job, e);
        return;
      }
      this.highWater.set(worker, 0);
    }
    if (Number.isFinite(cost)) {
      this.recentCosts.push(cost);
      if (this.recentCosts.length > RECENT_COSTS) this.recentCosts.shift();
    }
    const ctrl = new AbortController();
    const entry: Running = { worker, reserved: Math.max(this.hw(worker), cost), ctrl, done: Promise.resolve() };
    this.running.set(job, entry);
    entry.done = (async () => {
      try {
        await this.opts.run(job, worker, ctrl.signal);
      } catch (e) {
        // A rejection with a live signal is a failure, not a cancellation.
        if (!ctrl.signal.aborted) this.opts.onError?.(job, e);
      } finally {
        this.running.delete(job);
        // The worker reports its real WASM memory after every conversion
        // (undefined: it never converted, e.g. the file was skipped; 0: its
        // instance crashed and was discarded).
        const measured = worker.memoryBytes;
        const high = measured === undefined ? this.hw(worker) : measured;
        this.highWater.set(worker, high);
        // Recycle only a worker far above typical jobs that also holds more than its share of the budget.
        const typical = this.typicalCost();
        const oversized = typical > 0 && high > RECYCLE_FACTOR * typical && high > this.budget / this.size;
        if (
          ctrl.signal.aborted ||
          this.disposed ||
          worker.broken ||
          oversized ||
          this.idle.length + this.running.size >= this.size
        ) {
          this.highWater.delete(worker);
          worker.terminate();
        } else {
          this.idle.push(worker);
        }
      }
      if (!ctrl.signal.aborted) this.pump();
    })();
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.pump();
  }

  /** Change the number of slots (and the budget); extra idle workers are released. */
  resize(n: number, budgetBytes: number = this.budget): void {
    this.size = Math.max(1, Math.floor(n));
    this.budget = budgetBytes;
    while (this.idle.length > 0 && this.idle.length + this.running.size > this.size) {
      this.retire(this.idle[this.idle.length - 1] as ConvertWorker);
    }
    this.pump();
  }

  /**
   * Abort every running job and terminate all workers at once. Resolves when
   * the job functions have finished their cleanup. The pool can be reused:
   * new workers are created on demand, and a job that was waiting for memory
   * (never started) starts first.
   */
  async cancel(): Promise<void> {
    const entries = [...this.running.values()];
    for (const r of entries) r.ctrl.abort(new DOMException('Cancelled', 'AbortError'));
    for (const r of entries) {
      this.highWater.delete(r.worker);
      r.worker.terminate();
    }
    this.releaseIdle();
    await Promise.all(entries.map((r) => r.done));
  }

  /** Terminate idle workers (frees their WASM memory) and forget recent job sizes. */
  releaseIdle(): void {
    this.recentCosts.length = 0;
    for (const w of this.idle.splice(0)) {
      this.highWater.delete(w);
      w.terminate();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.head = null;
    for (const r of this.running.values()) {
      r.ctrl.abort();
      r.worker.terminate();
    }
    this.highWater.clear();
    this.releaseIdle();
  }
}
