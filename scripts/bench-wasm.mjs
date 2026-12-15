#!/usr/bin/env node
// WASM throughput and memory benchmark in Node (V8, the engine of Chrome and
// Edge), using worker_threads: one wasm instance per worker, one file per
// worker at a time. The web app uses a fresh worker per file; with
// filesPerWorker > 1 the memory column shows a reused instance's growth.
//
// Usage: node scripts/bench-wasm.mjs <wasm> <tiff> [workers=1,2,4] [filesPerWorker=3] [settings JSON='{}']
// Build the inputs with:
//   scripts/build-wasm.sh
//   cargo run --release -p pixelpareto-cli -- gen-fixture /tmp/24mp.tif
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

if (isMainThread) {
  const [wasmPath, tiffPath, workersArg = '1,2,4', perWorkerArg = '3', settingsArg = '{}'] = process.argv.slice(2);
  if (!wasmPath || !tiffPath) {
    console.error("usage: node scripts/bench-wasm.mjs <wasm> <tiff> [workers=1,2,4] [filesPerWorker=3] [settings JSON='{}']");
    process.exit(2);
  }
  const wasm = readFileSync(wasmPath);
  const tiff = readFileSync(tiffPath);
  const perWorker = Number(perWorkerArg);
  console.log(`input ${(tiff.length / 1e6).toFixed(1)} MB, ${availableParallelism()} CPUs\n`);
  console.log('| workers | files | wall time | files/s | ms per file (mean in worker) | decode ms (mean) | peak wasm memory per worker |');
  console.log('|---:|---:|---:|---:|---:|---:|---:|');
  for (const n of workersArg.split(',').map(Number)) {
    const start = performance.now();
    const results = await Promise.all(
      Array.from({ length: n }, () =>
        new Promise((resolve, reject) => {
          const w = new Worker(new URL(import.meta.url), { workerData: { wasm, tiff, files: perWorker, settingsJson: settingsArg } });
          w.once('message', resolve);
          w.once('error', reject);
        }),
      ),
    );
    const wall = (performance.now() - start) / 1000;
    const files = n * perWorker;
    const meanMs = results.flatMap((r) => r.times).reduce((a, b) => a + b, 0) / files;
    const decodeMs = results.flatMap((r) => r.decode).reduce((a, b) => a + b, 0) / files;
    const peak = Math.max(...results.map((r) => r.memory));
    console.log(
      `| ${n} | ${files} | ${wall.toFixed(1)} s | ${(files / wall).toFixed(2)} | ${meanMs.toFixed(0)} | ${decodeMs.toFixed(0)} | ${(peak / 1e6).toFixed(0)} MB |`,
    );
  }
} else {
  const { wasm, tiff, files, settingsJson } = workerData;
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
  const settings = new TextEncoder().encode(settingsJson);
  const times = [];
  const decode = [];
  for (let i = 0; i < files; i++) {
    const t = performance.now();
    const sp = e.pp_alloc(settings.length);
    new Uint8Array(memory.buffer, sp, settings.length).set(settings);
    const ip = e.pp_alloc(tiff.length);
    new Uint8Array(memory.buffer, ip, tiff.length).set(tiff);
    const status = e.pp_convert(ip, tiff.length, sp, settings.length);
    e.pp_free(sp, settings.length);
    const json = new TextDecoder().decode(new Uint8Array(memory.buffer, e.pp_result_json_ptr(), e.pp_result_json_len()));
    if (status !== 0) throw new Error(json);
    decode.push(JSON.parse(json).timingsMs.decode);
    // Copy the JPEG out as the app does.
    new Uint8Array(memory.buffer, e.pp_result_jpeg_ptr(), e.pp_result_jpeg_len()).slice();
    e.pp_result_clear();
    times.push(performance.now() - t);
  }
  parentPort.postMessage({ times, decode, memory: memory.buffer.byteLength });
}
