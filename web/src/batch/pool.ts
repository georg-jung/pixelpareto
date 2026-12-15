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
 * running jobs stay within `budgetBytes`. A job that does not fit waits at
 * the head of the line (no smaller job overtakes it, so it cannot starve);
 * once nothing else runs it starts alone, even if it exceeds the budget on
 * its own (with a finite budget, a cost of Infinity, for unknown
 * dimensions, always runs alone). docs/decisions.md #12 ("Worker memory
 * budget") has the reasoning.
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

interface Running {
  worker: ConvertWorker;
  cost: number;
  ctrl: AbortController;
  done: Promise<void>;
}

export class WorkerPool<J> {
  private size: number;
  private budget: number;
  private readonly running = new Map<J, Running>();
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

  /** Estimated memory of the running jobs. */
  get committedBytes(): number {
    let total = 0;
    for (const r of this.running.values()) total += r.cost;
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
      const { job, cost } = this.head;
      if (this.running.size > 0 && this.committedBytes + cost > this.budget) break; // waits for a running job
      this.head = null;
      this.start(job, cost);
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

  /** Change the number of slots and the budget. */
  resize(n: number, budgetBytes: number = this.budget): void {
    this.size = Math.max(1, Math.floor(n));
    this.budget = budgetBytes;
    this.pump();
  }

  /**
   * Abort every running job and terminate its worker at once. Resolves when
   * the job functions have finished their cleanup. The pool can be reused;
   * a job that was waiting for memory (never started) starts first.
   */
  async cancel(): Promise<void> {
    const entries = [...this.running.values()];
    for (const r of entries) r.ctrl.abort(new DOMException('Cancelled', 'AbortError'));
    for (const r of entries) r.worker.terminate();
    await Promise.all(entries.map((r) => r.done));
  }

  dispose(): void {
    this.disposed = true;
    this.head = null;
    for (const r of this.running.values()) {
      r.ctrl.abort();
      r.worker.terminate();
    }
  }
}
