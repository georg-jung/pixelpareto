/**
 * Comparison worker: one WASM instance holding one prepared image (the
 * comparison view, `pp_preview_*`).
 *
 * Protocol (see protocol.ts, ToCompareWorker / FromCompareWorker). Requests
 * run one at a time, first come first served, except that renders go before
 * encodes (not before an `open`: they belong to the new image). A WASM call
 * cannot be interrupted, so cancellation works on the queue:
 * - a new `open` drops everything queued;
 * - a new `encode` drops every queued (not yet running) encode;
 * - a new `render` drops queued renders with the same `slot`.
 * A `keep` is never dropped (except by an `open`); callers wait for the
 * encode before it.
 * Dropped requests are answered with `cancelled`. Between requests the
 * worker yields to its message queue, so a burst of messages is seen
 * before the next request starts.
 *
 * The opened Blob (a cheap reference to the file) is kept: an encode whose
 * color handling differs from the prepared one decodes the file again.
 * Nothing is written anywhere.
 */

import type { Settings } from '../settings/model';
import type { FromCompareWorker, PreviewInfo, ToCompareWorker } from './protocol';
import { Converter, WasmCrash } from './wasm';

interface WorkerScope {
  postMessage(message: FromCompareWorker, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<ToCompareWorker>) => void): void;
}
const scope = self as unknown as WorkerScope;

const PROGRESS_INTERVAL_MS = 100;

type Job = Exclude<ToCompareWorker, { type: 'init' }>;

let resolveModule: (m: WebAssembly.Module) => void = () => undefined;
const modulePromise = new Promise<WebAssembly.Module>((resolve) => {
  resolveModule = resolve;
});
let converter: Converter | null = null;
let currentId = -1;
let lastStage = -1;
let lastProgressAt = 0;

/** The file and the color handling it is prepared for (null: nothing prepared). */
let source: Blob | null = null;
let prepared: Settings['color'] | null = null;

const queue: Job[] = [];
let running = false;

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

function failed(id: number, code: string, message: string): void {
  scope.postMessage({ type: 'failed', id, code, message });
}

async function prepare(
  c: Converter,
  color: Settings['color'],
): Promise<PreviewInfo | { code: string; message: string }> {
  prepared = null;
  if (!source) return { code: 'not-open', message: 'No image is open.' };
  const r = await c.previewOpen(source, color);
  if (!r.ok) return r;
  prepared = color;
  return r.value;
}

async function run(job: Job): Promise<void> {
  const { id } = job;
  currentId = id;
  lastStage = -1;
  try {
    const c = await instance();
    if (job.type === 'open') {
      source = job.input;
      const r = await prepare(c, job.color);
      if ('code' in r) failed(id, r.code, r.message);
      else scope.postMessage({ type: 'opened', id, info: r });
    } else if (job.type === 'encode') {
      let info: PreviewInfo | undefined;
      if (prepared !== job.settings.color) {
        const r = await prepare(c, job.settings.color);
        if ('code' in r) {
          failed(id, r.code, r.message);
          return;
        }
        info = r;
      }
      const r = c.previewEncode(job.settings);
      if (r.ok) {
        const { report, jpeg } = r.value;
        scope.postMessage({ type: 'encoded', id, report, jpeg, ...(info ? { info } : {}) }, [jpeg]);
      } else failed(id, r.code, r.message);
    } else if (job.type === 'measure') {
      const r = c.previewMeasure(job.jpeg);
      if (r.ok) scope.postMessage({ type: 'measured', id, metrics: r.value });
      else failed(id, r.code, r.message);
    } else if (job.type === 'keep') {
      const r = c.previewKeep();
      if (r.ok) scope.postMessage({ type: 'kept', id });
      else failed(id, r.code, r.message);
    } else if (prepared === null) {
      // The image was lost (a crash): the view prepares it again.
      failed(id, 'not-open', 'The photo is not open.');
    } else {
      const r = c.previewRender(job.request);
      if (r.ok) {
        const { outW, outH } = job.request;
        scope.postMessage({ type: 'rendered', id, pixels: r.value, width: outW, height: outH }, [r.value]);
      } else failed(id, r.code, r.message);
    }
  } catch (e) {
    if (e instanceof WasmCrash) {
      // The instance and its image are gone; the next encode prepares again.
      converter = null;
      prepared = null;
      failed(
        id,
        'crashed',
        e.panic
          ? `The comparison crashed: ${e.panic}`
          : `The comparison crashed, most likely out of memory (${e.message}).`,
      );
    } else {
      const err = e as { name?: string; message?: string };
      failed(
        id,
        err.name === 'NotReadableError' || err.name === 'NotFoundError' ? 'read-failed' : 'internal',
        err.message ?? String(e),
      );
    }
  } finally {
    currentId = -1;
  }
}

/** Let queued messages arrive before choosing the next job. */
const yieldToMessages = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      await yieldToMessages();
      // Renders go before encodes, but never before an open (they are for the new image).
      const open = queue.findIndex((j) => j.type === 'open');
      const next = queue.findIndex((j, i) => j.type === 'render' && (open < 0 || i < open));
      const job = next >= 0 ? queue.splice(next, 1)[0] : queue.shift();
      if (!job) break;
      await run(job);
    }
  } finally {
    running = false;
  }
}

function drop(pred: (j: Job) => boolean): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    const j = queue[i] as Job;
    if (pred(j)) {
      queue.splice(i, 1);
      scope.postMessage({ type: 'cancelled', id: j.id });
    }
  }
}

scope.addEventListener('message', (e) => {
  const msg = e.data;
  switch (msg?.type) {
    case 'init':
      resolveModule(msg.module);
      instance().then(
        (c) => scope.postMessage({ type: 'ready', info: c.info() }),
        (err: unknown) => scope.postMessage({ type: 'init-failed', message: String((err as Error)?.message ?? err) }),
      );
      return;
    case 'open':
      // A new image makes everything queued for the old one pointless.
      drop(() => true);
      break;
    case 'encode':
      drop((j) => j.type === 'encode');
      break;
    case 'measure':
    case 'keep':
      break;
    case 'render':
      drop((j) => j.type === 'render' && j.slot === msg.slot);
      break;
    default:
      return;
  }
  queue.push(msg);
  void pump();
});
