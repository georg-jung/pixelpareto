/**
 * Main-thread side of the comparison worker (compare.worker.ts). Every
 * request returns a promise that resolves with the result, a failure, or
 * `cancelled` when a newer request superseded it in the worker's queue. It
 * never rejects; after terminate() pending requests resolve as cancelled.
 */

import type { Settings } from '../settings/model';
import { wasmModule, workerScriptUrl } from './client';
import workerUrl from './compare.worker.ts?worker&url';
import type {
  ConversionReport,
  FromCompareWorker,
  Metrics,
  PreviewInfo,
  RenderRequest,
  ToCompareWorker,
  WasmInfo,
} from './protocol';

export type Outcome<T> = { ok: true; value: T } | { ok: false; cancelled: boolean; code: string; message: string };

export interface Encoded {
  report: ConversionReport;
  /** The JPEG, for measuring it in another worker. */
  jpeg: ArrayBuffer;
  /** Set when the image was prepared again (the color handling changed). */
  info?: PreviewInfo;
}

export interface Rendered {
  pixels: ArrayBuffer;
  width: number;
  height: number;
}

/** What the comparison view needs from its worker (the real one, or a fake in tests). */
export interface CompareBackend {
  open(input: Blob, color: Settings['color']): Promise<Outcome<PreviewInfo>>;
  encode(settings: Settings, onProgress?: (stage: number, fraction: number) => void): Promise<Outcome<Encoded>>;
  /** PSNR and SSIMULACRA2 of a JPEG of the open photo (transferred). */
  measure(jpeg: ArrayBuffer): Promise<Outcome<Metrics>>;
  /** Set the last encode aside as the `kept` render layer (the blind A/B comparison). */
  keep(): Promise<Outcome<null>>;
  render(slot: string, request: RenderRequest): Promise<Outcome<Rendered>>;
  terminate(): void;
}

interface WorkerLike {
  postMessage(message: ToCompareWorker, transfer: Transferable[]): void;
  addEventListener(type: 'message', l: (e: MessageEvent<FromCompareWorker>) => void): void;
  addEventListener(type: 'error' | 'messageerror', l: (e: Event) => void): void;
  terminate(): void;
}

interface Pending {
  resolve: (o: Outcome<unknown>) => void;
  onProgress?: (stage: number, fraction: number) => void;
}

const cancelled = { ok: false, cancelled: true, code: 'cancelled', message: 'Superseded.' } as const;

export class CompareClient implements CompareBackend {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private worker: WorkerLike | null = null;
  private failure: string | null = null;
  private terminated = false;
  private readonly ready: Promise<WasmInfo | null>;

  constructor(start: Promise<{ worker: WorkerLike; module: WebAssembly.Module }>) {
    this.ready = start.then(
      ({ worker, module }) =>
        new Promise<WasmInfo | null>((resolve) => {
          if (this.terminated) {
            worker.terminate();
            resolve(null);
            return;
          }
          this.worker = worker;
          worker.addEventListener('message', (e) => {
            const m = e.data;
            if (m.type === 'ready') resolve(m.info);
            else if (m.type === 'init-failed') {
              this.fail(m.message);
              resolve(null);
            } else this.onMessage(m);
          });
          worker.addEventListener('error', (e) => {
            this.fail((e as ErrorEvent).message || 'The comparison worker failed.');
            resolve(null);
          });
          worker.addEventListener('messageerror', () => this.fail('A message from the worker could not be read.'));
          worker.postMessage({ type: 'init', module }, []);
        }),
      (e: unknown) => {
        this.fail(String((e as Error)?.message ?? e));
        return null;
      },
    );
  }

  static spawn(): CompareClient {
    return new CompareClient(
      Promise.all([workerScriptUrl(workerUrl), wasmModule()]).then(([url, module]) => ({
        worker: new Worker(url, { type: 'module', name: 'pixelpareto-compare' }) as unknown as WorkerLike,
        module,
      })),
    );
  }

  private fail(message: string): void {
    this.failure = message;
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      p.resolve({
        ok: false,
        cancelled: false,
        code: 'worker-failed',
        message: `The comparison worker failed: ${message}`,
      });
    }
  }

  private onMessage(m: FromCompareWorker): void {
    if (!('id' in m)) return;
    const p = this.pending.get(m.id);
    if (!p) return;
    if (m.type === 'progress') {
      p.onProgress?.(m.stage, m.fraction);
      return;
    }
    this.pending.delete(m.id);
    switch (m.type) {
      case 'opened':
        p.resolve({ ok: true, value: m.info });
        break;
      case 'encoded':
        p.resolve({ ok: true, value: { report: m.report, jpeg: m.jpeg, ...(m.info ? { info: m.info } : {}) } });
        break;
      case 'measured':
        p.resolve({ ok: true, value: m.metrics });
        break;
      case 'kept':
        p.resolve({ ok: true, value: null });
        break;
      case 'rendered':
        p.resolve({ ok: true, value: { pixels: m.pixels, width: m.width, height: m.height } });
        break;
      case 'failed':
        p.resolve({ ok: false, cancelled: false, code: m.code, message: m.message });
        break;
      case 'cancelled':
        p.resolve(cancelled);
        break;
    }
  }

  private async send<T>(
    make: (id: number) => ToCompareWorker,
    onProgress?: (stage: number, fraction: number) => void,
    transfer: Transferable[] = [],
  ): Promise<Outcome<T>> {
    // Allocate the id now, so requests keep the order they were made in.
    const id = this.nextId++;
    await this.ready;
    if (this.terminated) return cancelled;
    const worker = this.worker;
    if (this.failure !== null || !worker) {
      return {
        ok: false,
        cancelled: false,
        code: 'worker-failed',
        message: `The comparison worker is not available${this.failure ? `: ${this.failure}` : '.'}`,
      };
    }
    return new Promise<Outcome<T>>((resolve) => {
      this.pending.set(id, { resolve: resolve as (o: Outcome<unknown>) => void, onProgress });
      try {
        worker.postMessage(make(id), transfer);
      } catch (e) {
        this.pending.delete(id);
        resolve({ ok: false, cancelled: false, code: 'worker-failed', message: String(e) });
      }
    });
  }

  open(input: Blob, color: Settings['color']): Promise<Outcome<PreviewInfo>> {
    return this.send((id) => ({ type: 'open', id, input, color }));
  }

  encode(settings: Settings, onProgress?: (stage: number, fraction: number) => void): Promise<Outcome<Encoded>> {
    return this.send((id) => ({ type: 'encode', id, settings }), onProgress);
  }

  measure(jpeg: ArrayBuffer): Promise<Outcome<Metrics>> {
    return this.send((id) => ({ type: 'measure', id, jpeg }), undefined, [jpeg]);
  }

  keep(): Promise<Outcome<null>> {
    return this.send((id) => ({ type: 'keep', id }));
  }

  render(slot: string, request: RenderRequest): Promise<Outcome<Rendered>> {
    return this.send((id) => ({ type: 'render', id, slot, request }));
  }

  /** Stop the worker and free its memory (the WASM heap never shrinks otherwise). */
  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.worker?.terminate();
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.resolve(cancelled);
  }
}
