/**
 * Main-thread side of a conversion worker: one job at a time, promise-based.
 *
 * The WASM module is compiled once on the main thread and handed to every
 * worker, so workers never fetch anything. Engines with relaxed SIMD get the
 * build that uses it (hardware fused multiply-add: same results as native,
 * and quality measurement several times faster; docs/decisions.md); others,
 * such as Safari, get the plain SIMD128 build. In production builds the worker
 * script itself is started from a blob: URL, which makes the page's Content
 * Security Policy apply to it (a same-origin worker URL would need its own
 * CSP response header, which static hosts like GitHub Pages cannot send).
 */

import { hasRelaxedSimd } from '../capabilities';
import type { Settings } from '../settings/model';
import wasmUrl from '../wasm/pixelpareto.wasm?url';
import relaxedWasmUrl from '../wasm/pixelpareto-relaxed.wasm?url';
import workerUrl from './convert.worker.ts?worker&url';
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
  /**
   * Resolves with the outcome (failures included). Rejects only with
   * WorkerTerminated after terminate().
   */
  convert(job: ConvertJob, onProgress?: ProgressFn): Promise<ConvertOutcome>;
  terminate(): void;
}

export class WorkerTerminated extends Error {
  constructor() {
    super('Worker terminated');
    this.name = 'WorkerTerminated';
  }
}

export interface WorkerLike {
  postMessage(message: ToWorker | { type: 'init'; module: WebAssembly.Module }, transfer: Transferable[]): void;
  addEventListener(type: 'message', l: (e: MessageEvent<FromWorker>) => void): void;
  addEventListener(type: 'error' | 'messageerror', l: (e: Event) => void): void;
  terminate(): void;
}

/** How long a worker may take to start before its job fails. */
export const READY_TIMEOUT_MS = 30_000;

let modulePromise: Promise<WebAssembly.Module> | null = null;

async function compileWasm(path: string): Promise<WebAssembly.Module> {
  const url = new URL(path, document.baseURI);
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(fetch(url));
    } catch (e) {
      if (e instanceof WebAssembly.CompileError) throw e;
      // Wrong MIME type on some static hosts: fall back to a buffer.
    }
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load the encoder (${res.status}).`);
  return WebAssembly.compile(await res.arrayBuffer());
}

/** Compile the encoder once per page. */
export function wasmModule(): Promise<WebAssembly.Module> {
  // An engine that passes the probe but rejects the relaxed build still gets the plain one.
  modulePromise ??= hasRelaxedSimd()
    ? compileWasm(relaxedWasmUrl).catch((e: unknown) => {
        console.warn('Relaxed-SIMD build failed to load; using the plain build.', e);
        return compileWasm(wasmUrl);
      })
    : compileWasm(wasmUrl);
  modulePromise.catch(() => {
    modulePromise = null;
  });
  return modulePromise;
}

const blobUrls = new Map<string, Promise<string>>();

/**
 * A worker script as a blob: URL (production), so the page CSP governs it.
 * `scriptUrl` is a `?worker&url` import.
 */
export function workerScriptUrl(scriptUrl: string = workerUrl): Promise<string> {
  if (!import.meta.env.PROD) return Promise.resolve(scriptUrl);
  let p = blobUrls.get(scriptUrl);
  if (!p) {
    p = fetch(new URL(scriptUrl, document.baseURI))
      .then((r) => {
        if (!r.ok) throw new Error(`Could not load the worker (${r.status}).`);
        return r.blob();
      })
      .then((b) => URL.createObjectURL(new Blob([b], { type: 'text/javascript' })))
      .catch(() => new URL(scriptUrl, document.baseURI).href);
    blobUrls.set(scriptUrl, p);
  }
  return p;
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
  private worker: WorkerLike | null = null;
  broken = false;

  constructor(start: Promise<{ worker: WorkerLike; module: WebAssembly.Module }>) {
    this.ready = new Promise<WasmInfo>((resolve, reject) => {
      start.then(
        ({ worker, module }) => {
          if (this.terminated) {
            worker.terminate();
            reject(new WorkerTerminated());
            return;
          }
          this.worker = worker;
          worker.addEventListener('message', (e) => {
            const m = e.data;
            if (m.type === 'ready') resolve(m.info);
            else if (m.type === 'init-failed') {
              this.fail(m.message);
              reject(new Error(m.message));
            } else this.onMessage(m);
          });
          worker.addEventListener('error', (e) => {
            const msg = (e as ErrorEvent).message || 'The conversion worker failed.';
            this.fail(msg);
            reject(new Error(msg));
          });
          worker.addEventListener('messageerror', () => this.fail('A message from the worker could not be read.'));
          try {
            worker.postMessage({ type: 'init', module }, []);
          } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            this.fail(msg);
            reject(new Error(msg));
          }
        },
        (e: unknown) => {
          const msg = String((e as Error)?.message ?? e);
          this.fail(msg);
          reject(new Error(msg));
        },
      );
    });
    this.ready.catch(() => undefined);
  }

  static spawn(): WorkerClient {
    return new WorkerClient(
      Promise.all([workerScriptUrl(), wasmModule()]).then(([url, module]) => ({
        worker: new Worker(url, { type: 'module', name: 'pixelpareto' }) as unknown as WorkerLike,
        module,
      })),
    );
  }

  /** The worker is unusable: fail the job in flight and retire it. */
  private fail(message: string): void {
    this.broken = true;
    const p = this.pending;
    this.pending = null;
    p?.resolve({ ok: false, code: 'worker-failed', message: `The conversion worker failed: ${message}` });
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

  async convert(job: ConvertJob, onProgress?: ProgressFn): Promise<ConvertOutcome> {
    if (this.terminated) throw new WorkerTerminated();
    if (this.pending) throw new Error('Worker is busy');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('the worker did not start in time')), READY_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      if (this.terminated) throw new WorkerTerminated();
      this.broken = true;
      return {
        ok: false,
        code: 'worker-failed',
        message: `The conversion worker could not start: ${(e as Error).message}`,
      };
    } finally {
      clearTimeout(timer);
    }
    if (this.terminated) throw new WorkerTerminated();
    const worker = this.worker;
    if (!worker || this.broken) {
      return { ok: false, code: 'worker-failed', message: 'The conversion worker is not available.' };
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject, onProgress };
      const transfer = job.input instanceof ArrayBuffer ? [job.input] : [];
      try {
        worker.postMessage({ type: 'convert', id, name: job.name, input: job.input, settings: job.settings }, transfer);
      } catch (e) {
        this.pending = null;
        this.broken = true;
        resolve({
          ok: false,
          code: 'worker-failed',
          message: `The file could not be sent to the worker: ${String(e)}`,
        });
      }
    });
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.worker?.terminate();
    const p = this.pending;
    this.pending = null;
    p?.reject(new WorkerTerminated());
  }
}
