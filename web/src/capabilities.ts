/** What this browser can do; decides between full and fallback mode. */

// A minimal module using a v128 instruction (same probe as wasm-feature-detect).
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

// (v128, v128, v128) -> v128 doing f32x4.relaxed_madd: relaxed SIMD
// (Chrome/Edge 114+, Firefox 146+; not Safari as of 2026).
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 1, 96, 3, 123, 123, 123, 1, 123, 3, 2, 1, 0, 10, 13, 1, 11, 0, 32, 0, 32, 1, 32, 2,
  253, 133, 2, 11,
]);

function validates(bytes: Uint8Array<ArrayBuffer>): boolean {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(bytes);
  } catch {
    return false;
  }
}

/** Whether the engine accepts relaxed-SIMD instructions (picks the WASM build). */
export function hasRelaxedSimd(): boolean {
  return validates(RELAXED_SIMD_PROBE);
}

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
  /** A phone or tablet: no folders of TIFF exports, little memory (the app says so). */
  mobile: boolean;
}

/**
 * Phones and tablets, from what the browser says about itself. iPadOS
 * Safari reports a Mac, but one with a touch screen.
 */
export function isMobile(nav: {
  userAgent: string;
  maxTouchPoints?: number;
  userAgentData?: { mobile?: boolean };
}): boolean {
  if (nav.userAgentData?.mobile) return true;
  const ua = nav.userAgent;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
}

export function detectCapabilities(): Capabilities {
  const wasm = typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function';
  const simd = validates(SIMD_PROBE);
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } };
  const w = window as Window & { showDirectoryPicker?: unknown };
  return {
    wasm,
    simd,
    workers: typeof Worker === 'function',
    directoryPicker: typeof w.showDirectoryPicker === 'function' && window.isSecureContext,
    dropHandles: typeof DataTransferItem !== 'undefined' && 'getAsFileSystemHandle' in DataTransferItem.prototype,
    hardwareConcurrency: nav.hardwareConcurrency || undefined,
    deviceMemory: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    mobile: isMobile(nav),
  };
}
