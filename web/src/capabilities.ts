/** What this browser can do; decides between full and fallback mode. */

// A minimal module using a v128 instruction (same probe as wasm-feature-detect).
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

export interface Capabilities {
  wasm: boolean;
  simd: boolean;
  workers: boolean;
  /** showDirectoryPicker: read and write folders in place. */
  directoryPicker: boolean;
  /** Dropped folders can become writable handles. */
  dropHandles: boolean;
  hardwareConcurrency: number | undefined;
  /** GB, as reported by navigator.deviceMemory (Chromium only, capped at 8). */
  deviceMemory: number | undefined;
}

export function detectCapabilities(): Capabilities {
  const wasm = typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function';
  let simd = false;
  try {
    simd = wasm && WebAssembly.validate(SIMD_PROBE);
  } catch {
    simd = false;
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  const w = window as Window & { showDirectoryPicker?: unknown };
  return {
    wasm,
    simd,
    workers: typeof Worker === 'function',
    directoryPicker: typeof w.showDirectoryPicker === 'function' && window.isSecureContext,
    dropHandles: typeof DataTransferItem !== 'undefined' && 'getAsFileSystemHandle' in DataTransferItem.prototype,
    hardwareConcurrency: nav.hardwareConcurrency || undefined,
    deviceMemory: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
  };
}
