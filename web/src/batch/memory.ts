/**
 * Memory model for the worker pool: estimated peak WASM memory per job, the
 * budget all workers share, and the worker cap.
 *
 * Calibrated with scripts/measure-wasm-memory.mjs (V8) against the peak of a
 * fresh instance (every file gets a new worker). Measurements and reasoning:
 * docs/decisions.md #12 ("Worker memory budget"). The estimates stay a
 * little above them.
 */

import type { Settings } from '../settings/model';

export type JobMode = 'plain' | 'measure' | 'target';

const MAX_AUTO_WORKERS = 6;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Fixed part by mode: instance, allocator slack, metric state, the worker's JS heap. */
const BASE_BYTES: Record<JobMode, number> = { plain: 48 * MIB, measure: 128 * MIB, target: 128 * MIB };
/** Bytes per pixel at the peak, by mode. */
const BYTES_PER_PIXEL: Record<JobMode, number> = { plain: 13, measure: 25, target: 27 };

export function jobMode(settings: Pick<Settings, 'measure' | 'targetSsimulacra2'>): JobMode {
  if (settings.targetSsimulacra2 !== null) return 'target';
  return settings.measure === 'full' ? 'measure' : 'plain';
}

/**
 * Estimated peak WASM memory of converting one image. Usually the per-pixel
 * model; for files much larger than their pixels (layered or multi-page
 * TIFFs) or with alpha, decoding dominates: the whole file is in WASM memory
 * together with the decoded 16-bit samples, RGB (6 B/px) or RGBA (8 B/px)
 * plus its alpha-flattened RGB copy (6 B/px).
 */
export function estimateJobBytes(pixels: number, mode: JobMode, inputBytes = 0, alpha = false): number {
  const px = Math.max(0, pixels);
  const encode = BASE_BYTES[mode] + BYTES_PER_PIXEL[mode] * px;
  const decode = BASE_BYTES[mode] + Math.max(0, inputBytes) + (alpha ? 14 : 6) * px;
  return Math.max(encode, decode);
}

/**
 * Memory all workers together may hold: half the device memory, at least
 * 1 GiB. `navigator.deviceMemory` is capped at 8 (GB) and absent outside
 * Chromium; 8 is assumed when it is missing.
 */
export function memoryBudget(deviceMemoryGb: number | undefined): number {
  const gb = deviceMemoryGb && deviceMemoryGb > 0 ? deviceMemoryGb : 8;
  return Math.max(GIB, 0.5 * gb * GIB);
}

/** Worker cap in auto mode: one core left for the page, at most MAX_AUTO_WORKERS. */
export function autoWorkerCap(hardwareConcurrency: number | undefined): number {
  return Math.max(1, Math.min((hardwareConcurrency ?? 4) - 1, MAX_AUTO_WORKERS));
}
