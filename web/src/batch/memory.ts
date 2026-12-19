/**
 * Memory model for the worker pool: estimated peak WASM memory per job, the
 * budget all workers share, and the worker cap.
 *
 * Calibrated with scripts/measure-wasm-memory.mjs (V8) against the peak of a
 * fresh instance (every file gets a new worker). Measurements and reasoning:
 * docs/decisions.md #13 ("Worker memory budget"). The estimates stay a
 * little above them.
 */

import type { Settings } from '../settings/model';

const MAX_AUTO_WORKERS = 6;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Measurement and target search keep the pixels for SSIMULACRA2. */
export function isMeasured(settings: Pick<Settings, 'measure' | 'targetSsimulacra2'>): boolean {
  return settings.measure === 'full' || settings.targetSsimulacra2 !== null;
}

/**
 * Estimated peak WASM memory of converting one image: 48 MiB + 13 B/px, or
 * 128 MiB + 27 B/px when measured. For files much larger than their pixels
 * (layered or multi-page TIFFs) or with alpha, decoding dominates: the whole
 * file is in WASM memory together with the decoded 16-bit samples, RGB
 * (6 B/px) or RGBA (8 B/px) plus its alpha-flattened RGB copy (6 B/px).
 */
export function estimateJobBytes(pixels: number, measured: boolean, inputBytes = 0, alpha = false): number {
  const base = measured ? 128 * MIB : 48 * MIB;
  const encode = base + (measured ? 27 : 13) * pixels;
  const decode = base + inputBytes + (alpha ? 14 : 6) * pixels;
  return Math.max(encode, decode);
}

/**
 * Memory all workers together may hold: half the device memory, at least
 * 1 GiB. `navigator.deviceMemory` is capped at 8 (GB) and absent outside
 * Chromium; 8 is assumed when it is missing, 2 on phones and tablets.
 */
export function memoryBudget(deviceMemoryGb: number | undefined, mobile = false): number {
  const gb = deviceMemoryGb && deviceMemoryGb > 0 ? deviceMemoryGb : mobile ? 2 : 8;
  return Math.max(GIB, 0.5 * gb * GIB);
}

/** Worker cap in auto mode: one core left for the page, at most MAX_AUTO_WORKERS. */
export function autoWorkerCap(hardwareConcurrency: number | undefined): number {
  return Math.max(1, Math.min((hardwareConcurrency ?? 4) - 1, MAX_AUTO_WORKERS));
}
