/**
 * Bounded worker pool with backpressure and memory-budgeted admission.
 *
 * The pool pulls the next job only when a worker slot is free, and the job
 * function reads its input only then, so at most `size` inputs and `size`
 * outputs are in memory. Pausing stops dispatching (in-flight jobs finish);
 * cancelling terminates all workers immediately.
 *
 * Every job runs on a fresh worker that is terminated afterwards: WASM
 * memory never shrinks, and terminating the worker is the only way to give
 * it back. A job starts only while the estimated peaks (`cost`) of all
 * running jobs stay within `budgetBytes`: `next` receives a `fits` check and
 * hands out a job only when it passes, so a job that does not fit stays
 * with the caller. Once nothing runs, everything fits (a job larger than
 * the budget runs alone). docs/decisions.md #13 ("Worker memory budget")
 * has the reasoning.
 */

import type { ConvertWorker } from '../worker/client';

export interface PoolOptions<J> {
  /** Most jobs at once (cores, or the user's worker count). */
  size: number;
  /** Memory all running jobs together may need. Default: unlimited. */
  budgetBytes?: number;
  /** Estimated peak WASM memory of a job. Default: 0. */
  cost?: (job: J) => number;
  createWorker: () => ConvertWorker;
  /**
   * The next job to run, or undefined when there is none right now or the
   * next one does not pass `fits` (it then waits; nothing should overtake it).
   */
  next: (fits: (cost: number) => boolean) => J | undefined;
  /** Run one job on a worker. Must not throw for ordinary failures. */
  run: (job: J, worker: ConvertWorker, signal: AbortSignal) => Promise<void>;
  /** Called whenever nothing is in flight any more (after a job or an empty pump). */
  onDrain?: () => void;
  /**
   * A job could not run: the worker could not be created, or `run` threw
   * while not cancelled. The job is not retried automatically.
   */
  onError?: (job: J, error: unknown) => void;
}

interface Running {
  worker: ConvertWorker;
  cost: number;
  ctrl: AbortController;
  done: Promise<void>;
}

export class WorkerPool<J> {
  private size: number;
  private readonly budget: number;
  private readonly running = new Map<J, Running>();
  private paused = false;
  private disposed = false;

  constructor(private readonly opts: PoolOptions<J>) {
    this.size = Math.max(1, Math.floor(opts.size));
    this.budget = opts.budgetBytes ?? Number.POSITIVE_INFINITY;
  }

  get inFlight(): number {
    return this.running.size;
  }

  /** Estimated memory of the running jobs. */
  get committedBytes(): number {
    let total = 0;
    for (const r of this.running.values()) total += r.cost;
    return total;
  }

  /** Start as many jobs as slots and memory allow. */
  pump(): void {
    if (this.disposed) return;
    // A predicate, not "room left": Infinity - Infinity would be NaN.
    const fits = (cost: number) => this.running.size === 0 || this.committedBytes + cost <= this.budget;
    while (!this.paused && this.running.size < this.size) {
      const job = this.opts.next(fits);
      if (job === undefined) break;
      this.start(job, this.opts.cost?.(job) ?? 0);
    }
    if (this.running.size === 0) this.opts.onDrain?.();
  }

  private start(job: J, cost: number): void {
    let worker: ConvertWorker;
    try {
      worker = this.opts.createWorker();
    } catch (e) {
      this.opts.onError?.(job, e);
      return;
    }
    const ctrl = new AbortController();
    const entry: Running = { worker, cost, ctrl, done: Promise.resolve() };
    this.running.set(job, entry);
    entry.done = (async () => {
      try {
        await this.opts.run(job, worker, ctrl.signal);
      } catch (e) {
        // A rejection with a live signal is a failure, not a cancellation.
        if (!ctrl.signal.aborted) this.opts.onError?.(job, e);
      } finally {
        this.running.delete(job);
        worker.terminate();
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

  /** Change the number of slots. */
  resize(n: number): void {
    this.size = Math.max(1, Math.floor(n));
    this.pump();
  }

  /**
   * Abort every running job and terminate all workers at once. Resolves when
   * the job functions have finished their cleanup. The pool can be reused:
   * new workers are created on demand.
   */
  async cancel(): Promise<void> {
    const entries = [...this.running.values()];
    for (const r of entries) r.ctrl.abort(new DOMException('Cancelled', 'AbortError'));
    for (const r of entries) r.worker.terminate();
    await Promise.all(entries.map((r) => r.done));
  }

  dispose(): void {
    this.disposed = true;
    for (const r of this.running.values()) {
      r.ctrl.abort();
      r.worker.terminate();
    }
  }
}
