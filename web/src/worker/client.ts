/**
 * Main-thread side of a conversion worker: one job at a time, promise-based.
 */

import type { Settings } from '../settings/model';
import type { ConversionReport, FromWorker, ToWorker, WasmInfo } from './protocol';

export type ConvertOutcome =
  { ok: true; jpeg: ArrayBuffer; report: ConversionReport } | { ok: false; code: string; message: string };

export interface ConvertJob {
  name: string;
  input: Blob | ArrayBuffer;
  settings: Settings;
}

export type ProgressFn = (stage: number, fraction: number) => void;

/** What the pool needs from a worker (the real one, or a fake in tests). */
export interface ConvertWorker {
  readonly ready: Promise<WasmInfo>;
  /** The worker died and must not be reused. */
  readonly broken?: boolean;
  convert(job: ConvertJob, onProgress?: ProgressFn): Promise<ConvertOutcome>;
  terminate(): void;
}

export class WorkerTerminated extends Error {
  constructor() {
    super('Worker terminated');
    this.name = 'WorkerTerminated';
  }
}

interface WorkerLike {
  postMessage(message: ToWorker, transfer: Transferable[]): void;
  addEventListener(type: 'message', l: (e: MessageEvent<FromWorker>) => void): void;
  addEventListener(type: 'error', l: (e: ErrorEvent) => void): void;
  terminate(): void;
}

export class WorkerClient implements ConvertWorker {
  readonly ready: Promise<WasmInfo>;
  private nextId = 1;
  private pending: {
    id: number;
    resolve: (o: ConvertOutcome) => void;
    reject: (e: unknown) => void;
    onProgress: ProgressFn | undefined;
  } | null = null;
  private terminated = false;
  broken = false;

  constructor(private readonly worker: WorkerLike) {
    this.ready = new Promise((resolve, reject) => {
      worker.addEventListener('message', (e) => {
        const m = e.data;
        if (m.type === 'ready') resolve(m.info);
        else if (m.type === 'init-failed') reject(new Error(m.message));
        else this.onMessage(m);
      });
      worker.addEventListener('error', (e) => {
        const err = new Error(e.message || 'The conversion worker failed.');
        this.broken = true;
        reject(err);
        // A worker-level error during a job (e.g. the worker was killed for memory).
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.resolve({ ok: false, code: 'crashed', message: err.message });
        }
      });
    });
    this.ready.catch(() => undefined);
  }

  static spawn(): WorkerClient {
    const w = new Worker(new URL('./convert.worker.ts', import.meta.url), { type: 'module', name: 'pixelpareto' });
    return new WorkerClient(w as unknown as WorkerLike);
  }

  private onMessage(m: FromWorker): void {
    const p = this.pending;
    if (!p) return;
    if (m.type === 'progress' && m.id === p.id) {
      p.onProgress?.(m.stage, m.fraction);
    } else if (m.type === 'done' && m.id === p.id) {
      this.pending = null;
      p.resolve({ ok: true, jpeg: m.jpeg, report: m.report });
    } else if (m.type === 'failed' && m.id === p.id) {
      this.pending = null;
      p.resolve({ ok: false, code: m.code, message: m.message });
    }
  }

  convert(job: ConvertJob, onProgress?: ProgressFn): Promise<ConvertOutcome> {
    if (this.terminated) return Promise.reject(new WorkerTerminated());
    if (this.pending) return Promise.reject(new Error('Worker is busy'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject, onProgress };
      const transfer = job.input instanceof ArrayBuffer ? [job.input] : [];
      this.worker.postMessage(
        { type: 'convert', id, name: job.name, input: job.input, settings: job.settings },
        transfer,
      );
    });
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.worker.terminate();
    const p = this.pending;
    this.pending = null;
    p?.reject(new WorkerTerminated());
  }
}
