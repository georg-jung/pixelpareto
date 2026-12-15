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
}

/** Bytes of memory a worker needs for a 24 MP 16-bit TIFF, conservatively. */
export const BYTES_PER_WORKER = 1024 ** 3;
export const MAX_AUTO_WORKERS = 6;

/**
 * Default pool size: one core left for the page, bounded by memory (when the
 * browser reports it via `navigator.deviceMemory`, which is capped at 8) and
 * by MAX_AUTO_WORKERS.
 */
export function autoPoolSize(hardwareConcurrency: number | undefined, deviceMemoryGb: number | undefined): number {
  const cpu = Math.max(1, (hardwareConcurrency ?? 4) - 1);
  // Leave about 1 GB for the page and the browser itself.
  const mem =
    deviceMemoryGb && deviceMemoryGb > 0
      ? Math.max(1, Math.floor((deviceMemoryGb * 1024 ** 3) / BYTES_PER_WORKER) - 1)
      : MAX_AUTO_WORKERS;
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

  get isPaused(): boolean {
    return this.paused;
  }

  get capacity(): number {
    return this.size;
  }

  /** Jobs currently running, in start order. */
  get jobs(): J[] {
    return [...this.running.keys()];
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
    const worker = this.acquire();
    const ctrl = new AbortController();
    const entry: Running = { worker, ctrl, done: Promise.resolve() };
    this.running.set(job, entry);
    entry.done = (async () => {
      try {
        await this.opts.run(job, worker, ctrl.signal);
      } catch {
        // `run` reports its own failures; a throw here is a cancelled job.
      } finally {
        this.running.delete(job);
        if (ctrl.signal.aborted || this.disposed || (worker as { broken?: boolean }).broken) {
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
