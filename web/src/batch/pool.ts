/**
 * Bounded worker pool with backpressure.
 *
 * The pool pulls the next job only when a worker slot is free, and the job
 * function reads its input only then, so at most `size` inputs and `size`
 * outputs are in memory. Pausing stops dispatching (in-flight jobs finish);
 * cancelling terminates all workers immediately.
 */

import type { ConvertWorker } from '../worker/client';

export interface PoolOptions<J> {
  size: number;
  createWorker: () => ConvertWorker;
  /** The next job to run, or undefined when there is none right now. */
  next: () => J | undefined;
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

export const MAX_AUTO_WORKERS = 6;
/** Assume a 24 MP photo before a folder is scanned. */
export const TYPICAL_INPUT_PIXELS = 24_000_000;

/**
 * Peak memory of one worker, matching ~0.5 GB measured for 24 MP.
 */
export function estimateWorkerBytes(pixels: number): number {
  return 100 * 1024 ** 2 + 17 * pixels;
}

/**
 * Default pool size: one core left for the page, at most MAX_AUTO_WORKERS,
 * and workers × estimated peak ≤ max(1 GB, half the device memory).
 * `navigator.deviceMemory` is capped at 8 (GB) and absent outside Chromium;
 * 8 is assumed when it is missing.
 */
export function autoPoolSize(
  hardwareConcurrency: number | undefined,
  deviceMemoryGb: number | undefined,
  largestInputPixels: number = TYPICAL_INPUT_PIXELS,
): number {
  const cpu = Math.max(1, (hardwareConcurrency ?? 4) - 1);
  const gb = deviceMemoryGb && deviceMemoryGb > 0 ? deviceMemoryGb : 8;
  const budget = Math.max(1024 ** 3, 0.5 * gb * 1024 ** 3);
  const mem = Math.max(1, Math.floor(budget / estimateWorkerBytes(Math.max(0, largestInputPixels))));
  return Math.max(1, Math.min(cpu, mem, MAX_AUTO_WORKERS));
}

interface Running {
  worker: ConvertWorker;
  ctrl: AbortController;
  done: Promise<void>;
}

export class WorkerPool<J> {
  private size: number;
  private readonly idle: ConvertWorker[] = [];
  private readonly running = new Map<J, Running>();
  private paused = false;
  private disposed = false;

  constructor(private readonly opts: PoolOptions<J>) {
    this.size = Math.max(1, Math.floor(opts.size));
  }

  get inFlight(): number {
    return this.running.size;
  }

  /** Start as many jobs as there are free slots. */
  pump(): void {
    if (this.disposed) return;
    while (!this.paused && this.running.size < this.size) {
      const job = this.opts.next();
      if (job === undefined) break;
      this.start(job);
    }
    if (this.running.size === 0) this.opts.onDrain?.();
  }

  private acquire(): ConvertWorker {
    return this.idle.pop() ?? this.opts.createWorker();
  }

  private start(job: J): void {
    let worker: ConvertWorker;
    try {
      worker = this.acquire();
    } catch (e) {
      this.opts.onError?.(job, e);
      return;
    }
    const ctrl = new AbortController();
    const entry: Running = { worker, ctrl, done: Promise.resolve() };
    this.running.set(job, entry);
    entry.done = (async () => {
      try {
        await this.opts.run(job, worker, ctrl.signal);
      } catch (e) {
        // A rejection with a live signal is a failure, not a cancellation.
        if (!ctrl.signal.aborted) this.opts.onError?.(job, e);
      } finally {
        this.running.delete(job);
        if (ctrl.signal.aborted || this.disposed || worker.broken) {
          worker.terminate();
        } else if (this.idle.length + this.running.size < this.size) {
          this.idle.push(worker);
        } else {
          worker.terminate();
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

  /** Change the number of slots; extra idle workers are released. */
  resize(n: number): void {
    this.size = Math.max(1, Math.floor(n));
    while (this.idle.length > 0 && this.idle.length + this.running.size > this.size) {
      this.idle.pop()?.terminate();
    }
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
    this.releaseIdle();
    await Promise.all(entries.map((r) => r.done));
  }

  /** Terminate idle workers (frees their WASM memory). */
  releaseIdle(): void {
    for (const w of this.idle.splice(0)) w.terminate();
  }

  dispose(): void {
    this.disposed = true;
    for (const r of this.running.values()) {
      r.ctrl.abort();
      r.worker.terminate();
    }
    this.releaseIdle();
  }
}
