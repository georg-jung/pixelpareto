/**
 * Memory model for the worker pool: estimated peak WASM memory per job, the
 * budget all workers share, and the worker cap.
 *
 * Calibrated with scripts/measure-wasm-memory.mjs (V8) against the memory a
 * *reused* worker settles at, which is higher than a fresh instance's peak
 * (allocator fragmentation). Measurements and reasoning: docs/decisions.md
 * #11 ("Worker memory budget"). The estimates stay a little above them.
 */

import type { Settings } from '../settings/model';

export type JobMode = 'plain' | 'measure' | 'target';

export const MAX_AUTO_WORKERS = 6;
/** A 24 MP photo: what "typical" means for the worker count shown as Auto (N). */
export const TYPICAL_INPUT_PIXELS = 24_000_000;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Fixed part by mode: instance, allocator slack, metric state, the worker's JS heap. */
export const BASE_BYTES: Record<JobMode, number> = { plain: 48 * MIB, measure: 128 * MIB, target: 128 * MIB };
/** Bytes per pixel of a reused worker's high-water mark, by mode. */
export const BYTES_PER_PIXEL: Record<JobMode, number> = { plain: 19, measure: 25, target: 27 };

export function jobMode(settings: Pick<Settings, 'measure' | 'targetSsimulacra2'>): JobMode {
  if (settings.targetSsimulacra2 !== null) return 'target';
  return settings.measure === 'full' ? 'measure' : 'plain';
}

/** Decoded 16-bit RGB samples per pixel, alive together with the input file while decoding. */
const DECODED_BYTES_PER_PIXEL = 6;

/**
 * Estimated memory a worker holds after converting one image. Usually the
 * per-pixel model; for files much larger than their pixels (layered or
 * multi-page TIFFs) the decode step dominates: the whole file is in WASM
 * memory together with the decoded samples.
 */
export function estimateJobBytes(pixels: number, mode: JobMode, inputBytes = 0): number {
  const px = Math.max(0, pixels);
  const encode = BASE_BYTES[mode] + BYTES_PER_PIXEL[mode] * px;
  const decode = BASE_BYTES[mode] + Math.max(0, inputBytes) + DECODED_BYTES_PER_PIXEL * px;
  return Math.max(encode, decode);
}

/**
 * Pixels to assume when the header could not be read: an uncompressed
 * 16-bit RGB file of this size, and at least a typical photo.
 */
export function fallbackPixels(inputBytes: number): number {
  return Math.max(TYPICAL_INPUT_PIXELS, inputBytes / 6);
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

/** Workers that run at once in auto mode on a batch of typical (24 MP) photos, for display. */
export function typicalAutoWorkers(
  hardwareConcurrency: number | undefined,
  deviceMemoryGb: number | undefined,
): number {
  const fit = Math.floor(memoryBudget(deviceMemoryGb) / estimateJobBytes(TYPICAL_INPUT_PIXELS, 'plain'));
  return Math.max(1, Math.min(autoWorkerCap(hardwareConcurrency), fit));
}
