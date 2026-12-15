/**
 * Conversion worker: one WASM instance, one image at a time.
 *
 * Protocol (see protocol.ts): main → {type:'init', module} once, then
 * {type:'convert', id, name, input, settings};
 * worker → {type:'ready', info}, {type:'progress', id, stage, fraction},
 * {type:'done', id, jpeg (transferred), report, memoryBytes},
 * {type:'failed', id, code, message, memoryBytes} (memoryBytes: the WASM
 * memory size after the job, i.e. the instance's high-water mark).
 * If the instance traps (panic, out of memory), the job fails with code
 * 'crashed'; the client then retires this worker (a fresh instance would be
 * created here otherwise).
 */

import type { ConvertRequest, FromWorker, ToWorker } from './protocol';
import { Converter, WasmCrash } from './wasm';

interface WorkerScope {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<ToWorker>) => void): void;
}
const scope = self as unknown as WorkerScope;

/** Progress messages per job are limited to one per this many ms (stage changes always pass). */
const PROGRESS_INTERVAL_MS = 100;

let resolveModule: (m: WebAssembly.Module) => void = () => undefined;
const modulePromise = new Promise<WebAssembly.Module>((resolve) => {
  resolveModule = resolve;
});
let converter: Converter | null = null;
let currentId = -1;
let lastStage = -1;
let lastProgressAt = 0;

async function instance(): Promise<Converter> {
  if (converter?.usable) return converter;
  converter = await Converter.create(await modulePromise, {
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

async function handle(msg: ConvertRequest): Promise<void> {
  const { id } = msg;
  currentId = id;
  lastStage = -1;
  try {
    const c = await instance();
    const result = await c.convert(msg.input, msg.settings);
    if (result.ok) {
      scope.postMessage({ type: 'done', id, jpeg: result.jpeg, report: result.report, memoryBytes: c.memoryBytes }, [
        result.jpeg,
      ]);
    } else {
      scope.postMessage({ type: 'failed', id, code: result.code, message: result.message, memoryBytes: c.memoryBytes });
    }
  } catch (e) {
    if (e instanceof WasmCrash) {
      converter = null;
      const oom = !e.panic || /alloc|memory|capacity/i.test(e.panic);
      scope.postMessage({
        type: 'failed',
        id,
        memoryBytes: 0,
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
        memoryBytes: converter?.memoryBytes ?? 0,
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
  if (msg?.type === 'init') {
    resolveModule(msg.module);
    instance().then(
      (c) => scope.postMessage({ type: 'ready', info: c.info() }),
      (err: unknown) => scope.postMessage({ type: 'init-failed', message: String((err as Error)?.message ?? err) }),
    );
  } else if (msg?.type === 'convert') {
    chain = chain.then(() => handle(msg));
  }
});
