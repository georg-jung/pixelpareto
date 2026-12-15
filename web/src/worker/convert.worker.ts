/**
 * Conversion worker: one WASM instance, one image at a time.
 *
 * Protocol (see protocol.ts): main → {type:'convert', id, name, input, settings};
 * worker → {type:'ready', info}, {type:'progress', id, stage, fraction},
 * {type:'done', id, jpeg (transferred), report}, {type:'failed', id, code, message}.
 * If the instance traps (panic, out of memory), the job fails with code
 * 'crashed' and a fresh instance is created before the next job.
 */

import wasmUrl from '../wasm/pixelpareto.wasm?url';
import type { FromWorker, ToWorker } from './protocol';
import { Converter, WasmCrash } from './wasm';

interface WorkerScope {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<ToWorker>) => void): void;
}
const scope = self as unknown as WorkerScope;

/** Progress messages per job are limited to one per this many ms (stage changes always pass). */
const PROGRESS_INTERVAL_MS = 100;

let modulePromise: Promise<WebAssembly.Module> | null = null;
let converter: Converter | null = null;
let currentId = -1;
let lastStage = -1;
let lastProgressAt = 0;

function compile(): Promise<WebAssembly.Module> {
  modulePromise ??= (async () => {
    const url = new URL(wasmUrl, import.meta.url);
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(fetch(url));
      } catch {
        // Wrong MIME type on some static hosts: fall back to a buffer.
      }
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load the encoder (${res.status}).`);
    return WebAssembly.compile(await res.arrayBuffer());
  })();
  return modulePromise;
}

async function instance(): Promise<Converter> {
  if (converter?.usable) return converter;
  converter = await Converter.create(await compile(), {
    now: () => performance.now(),
    progress: (stage, fraction) => {
      const now = performance.now();
      if (stage === lastStage && now - lastProgressAt < PROGRESS_INTERVAL_MS && fraction < 1) return;
      lastStage = stage;
      lastProgressAt = now;
      scope.postMessage({ type: 'progress', id: currentId, stage, fraction });
    },
  });
  return converter;
}

async function handle(msg: ToWorker): Promise<void> {
  const { id } = msg;
  currentId = id;
  lastStage = -1;
  try {
    const c = await instance();
    const result = await c.convert(msg.input, msg.settings);
    if (result.ok) {
      scope.postMessage({ type: 'done', id, jpeg: result.jpeg, report: result.report }, [result.jpeg]);
    } else {
      scope.postMessage({ type: 'failed', id, code: result.code, message: result.message });
    }
  } catch (e) {
    if (e instanceof WasmCrash) {
      converter = null;
      const oom = !e.panic || /alloc|memory|capacity/i.test(e.panic);
      scope.postMessage({
        type: 'failed',
        id,
        code: 'crashed',
        message: e.panic
          ? `The converter crashed: ${e.panic}`
          : `The converter crashed${oom ? ', most likely out of memory. Try fewer parallel workers' : ''} (${e.message}).`,
      });
    } else {
      const err = e as { name?: string; message?: string };
      scope.postMessage({
        type: 'failed',
        id,
        code: err.name === 'NotReadableError' || err.name === 'NotFoundError' ? 'read-failed' : 'internal',
        message: err.message ?? String(e),
      });
    }
  } finally {
    currentId = -1;
  }
}

// Jobs are serialized: the pool sends one at a time, but be defensive.
let chain: Promise<void> = Promise.resolve();
scope.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg?.type === 'convert') chain = chain.then(() => handle(msg));
});

instance().then(
  (c) => scope.postMessage({ type: 'ready', info: c.info() }),
  (e: unknown) => scope.postMessage({ type: 'init-failed', message: String((e as Error)?.message ?? e) }),
);
