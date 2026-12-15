#!/usr/bin/env node
// Peak WASM memory of one conversion, per input and mode, in Node (V8, the
// engine of Chrome and Edge). Each measurement runs in a fresh worker thread
// with a fresh instance, so the result is the high-water mark of that job
// alone. Calibrates `estimateJobBytes` in web/src/batch/memory.ts.
//
// Usage: node scripts/measure-wasm-memory.mjs <wasm> <image>...
// Options: --modes=plain,measure,target  (default: all three)
//          --settings=JSON  merged into every mode, e.g. '{"progressive":"search"}'
//          --sequence  instead, run all images in order in one instance and
//                      print the memory after each (reuse / fragmentation)
// Build the inputs with:
//   scripts/build-wasm.sh
//   cargo run --release -p pixelpareto-cli -- gen-fixture --width 6000 --height 4000 /tmp/24mp.tif
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const MODES = {
  plain: {},
  measure: { measure: 'full' },
  target: { targetSsimulacra2: 85 },
};

if (isMainThread) {
  const args = process.argv.slice(2);
  const sequence = args.includes('--sequence');
  const modesArg = args.find((a) => a.startsWith('--modes='));
  const modes = Object.entries(MODES).filter(([m]) => !modesArg || modesArg.slice(8).split(',').includes(m));
  const extraArg = args.find((a) => a.startsWith('--settings='));
  const extra = extraArg ? JSON.parse(extraArg.slice(11)) : {};
  const [wasmPath, ...images] = args.filter((a) => !a.startsWith('--'));
  if (!wasmPath || images.length === 0) {
    console.error('usage: node scripts/measure-wasm-memory.mjs <wasm> <image>... [--sequence]');
    process.exit(2);
  }
  const wasm = readFileSync(wasmPath);
  const run = (files, settings) =>
    new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: { wasm, files, settings } });
      w.once('message', resolve);
      w.once('error', reject);
    });
  if (!sequence) {
    console.log('| image | MB | MP | mode | peak wasm memory | bytes/px |');
    console.log('|---|---:|---:|---|---:|---:|');
  }
  for (const path of sequence ? [] : images) {
    const bytes = readFileSync(path).length;
    for (const [mode, settings] of modes) {
      const [r] = await run([path], { ...settings, ...extra });
      console.log(
        `| ${basename(path)} | ${(bytes / 1e6).toFixed(1)} | ${(r.pixels / 1e6).toFixed(1)} | ${mode} | ${(r.memory / 2 ** 20).toFixed(0)} MiB | ${(r.memory / r.pixels).toFixed(1)} |`,
      );
    }
  }
  if (sequence) {
    for (const [mode, settings] of modes) {
      const rs = await run(images, { ...settings, ...extra });
      console.log(`sequence (${mode}): ${rs.map((r) => `${(r.memory / 2 ** 20).toFixed(0)}`).join(' → ')} MiB`);
    }
  }
} else {
  const { wasm, files, settings } = workerData;
  let memory;
  const { instance } = await WebAssembly.instantiate(wasm, {
    env: {
      pp_now: () => performance.now(),
      pp_progress: () => {},
      pp_panic: (ptr, len) => {
        console.error(new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len)));
      },
    },
  });
  const e = instance.exports;
  memory = e.memory;
  const json = new TextEncoder().encode(JSON.stringify(settings));
  const out = [];
  for (const path of files) {
    const input = readFileSync(path);
    const sp = e.pp_alloc(json.length);
    new Uint8Array(memory.buffer, sp, json.length).set(json);
    const ip = e.pp_alloc(input.length);
    new Uint8Array(memory.buffer, ip, input.length).set(input);
    const status = e.pp_convert(ip, input.length, sp, json.length);
    e.pp_free(sp, json.length);
    const doc = JSON.parse(
      new TextDecoder().decode(new Uint8Array(memory.buffer, e.pp_result_json_ptr(), e.pp_result_json_len())),
    );
    if (status !== 0) throw new Error(JSON.stringify(doc));
    new Uint8Array(memory.buffer, e.pp_result_jpeg_ptr(), e.pp_result_jpeg_len()).slice();
    e.pp_result_clear();
    out.push({ memory: memory.buffer.byteLength, pixels: doc.input.width * doc.input.height });
  }
  parentPort.postMessage(out);
}
