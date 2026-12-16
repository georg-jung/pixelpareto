/**
 * Messages between the main thread and convert.worker.ts, and the report
 * types mirroring crates/pixelpareto-core/src/pipeline.rs (ConversionReport).
 */

import type { Settings } from '../settings/model';

/** Pipeline stages in the order of `Stage::index()` in pipeline.rs. */
export const STAGES = ['decode', 'color', 'encode', 'metadata', 'measure'] as const;
export type StageName = (typeof STAGES)[number];
export const STAGE_LABELS: Record<StageName, string> = {
  decode: 'Decoding',
  color: 'Color',
  encode: 'Encoding',
  metadata: 'Metadata',
  measure: 'Measuring',
};

export interface WasmInfo {
  version: string;
  encoder: string;
  simd128: boolean;
  /** Built with relaxed SIMD (scripts/build-wasm.sh builds both variants). */
  relaxedSimd: boolean;
}

export interface SourceInfo {
  format: string;
  compression: string;
  bitsPerSample: number;
  colorModel: string;
  alphaFlattened: boolean;
  warnings: string[];
}

/** Mirrors `metrics::Metrics`. */
export interface Metrics {
  psnr: number | null;
  ssimulacra2: number;
}

export interface ConversionReport {
  input: SourceInfo & { width: number; height: number; orientation: number; bytes: number };
  output: {
    width: number;
    height: number;
    bytes: number;
    encode: {
      quality: number;
      chroma: '444' | '422' | '420' | null;
      progressive: string;
      effort: string;
      adaptiveQuantization: boolean;
    };
    /** zenjpeg's trellis for this image size; 'legacy' above ≈22 MP at 4:4:4 (balanced). */
    trellis: 'none' | 'rdo' | 'legacy';
    /** AQ requested and effective (the legacy trellis ignores it). */
    adaptiveQuantizationApplied: boolean;
  };
  color: {
    source: string;
    output: string;
    convertedToSrgb: boolean;
    embeddedProfile: string | null;
    warnings: string[];
  };
  metadata: {
    captureTime: string | null;
    camera: string | null;
    lens: string | null;
    written: string[];
    removed: string[];
    warnings: string[];
    sourceHadLocation: boolean;
    locationWritten: boolean;
  };
  /** Present when a target SSIMULACRA2 was requested. */
  target?: {
    target: number;
    reached: boolean;
    chosenQuality: number;
    attempts: { quality: number; bytes: number; ssimulacra2: number }[];
  } | null;
  /** PSNR is capped at 100 dB (identical pixels). Always present in target mode. */
  metrics: Metrics | null;
  timingsMs: { decode: number; color: number; encode: number; metadata: number; measure: number };
  warnings: string[];
}

export interface ConvertRequest {
  type: 'convert';
  id: number;
  name: string;
  /**
   * The input. A Blob (e.g. the `File` from the directory handle) is streamed
   * straight into WASM memory, so the bytes exist only once; an ArrayBuffer
   * is transferred and copied.
   */
  input: Blob | ArrayBuffer;
  settings: Settings;
}

/** First message: the compiled encoder (compiled once on the main thread). */
export interface InitRequest {
  type: 'init';
  module: WebAssembly.Module;
}

export type ToWorker = InitRequest | ConvertRequest;

export type FromWorker =
  | { type: 'ready'; info: WasmInfo }
  | { type: 'init-failed'; message: string }
  | { type: 'progress'; id: number; stage: number; fraction: number }
  | { type: 'done'; id: number; jpeg: ArrayBuffer; report: ConversionReport }
  | { type: 'failed'; id: number; code: string; message: string };

// ---------------------------------------------------------------- comparison
// Messages between the main thread and compare.worker.ts (one image, the
// `pp_preview_*` ABI of crates/pixelpareto-wasm, `preview.rs` in the core).

/** Mirrors `PreviewInfo` in crates/pixelpareto-core/src/preview.rs. */
export interface PreviewInfo {
  /** Upright dimensions. */
  width: number;
  height: number;
  bitsPerSample: number;
  /** Source and JPEG are converted to sRGB for display (wide-gamut source kept in its space). */
  displayConverted: boolean;
  warnings: string[];
}

/**
 * Layer indices of `preview::Layer::from_index`. `kept` is the encode set
 * aside by a `keep` request (the blind A/B comparison).
 */
export const RENDER_LAYERS = ['source', 'jpeg', 'difference', 'kept'] as const;
export type RenderLayer = (typeof RENDER_LAYERS)[number];

/** A region of the upright image resampled to outW × outH display pixels. */
export interface RenderRequest {
  layer: RenderLayer;
  x: number;
  y: number;
  w: number;
  h: number;
  outW: number;
  outH: number;
  /** Amplification of the difference layer (1 = none). */
  gain: number;
}

export type ToCompareWorker =
  | InitRequest
  /** Decode and prepare the image. The Blob is kept to re-prepare it when the color handling changes. */
  | { type: 'open'; id: number; input: Blob; color: Settings['color'] }
  /** Encode with these settings. A newer encode drops older queued ones. */
  | { type: 'encode'; id: number; settings: Settings }
  /**
   * Measure a JPEG of the open image. The view sends this to a second,
   * short-lived worker, so the slow measurement never delays rendering.
   */
  | { type: 'measure'; id: number; jpeg: ArrayBuffer }
  /** Set the last encode aside as the `kept` layer (a second 8-bit decode of the photo). */
  | { type: 'keep'; id: number }
  /** Render pixels. A newer render with the same `slot` drops older queued ones. */
  | { type: 'render'; id: number; slot: string; request: RenderRequest };

export type FromCompareWorker =
  | { type: 'ready'; info: WasmInfo }
  | { type: 'init-failed'; message: string }
  | { type: 'progress'; id: number; stage: number; fraction: number }
  | { type: 'opened'; id: number; info: PreviewInfo }
  /** `info` is set when the image was prepared again for another color handling. */
  | { type: 'encoded'; id: number; report: ConversionReport; jpeg: ArrayBuffer; info?: PreviewInfo }
  | { type: 'measured'; id: number; metrics: Metrics }
  | { type: 'kept'; id: number }
  | { type: 'rendered'; id: number; pixels: ArrayBuffer; width: number; height: number }
  | { type: 'failed'; id: number; code: string; message: string }
  | { type: 'cancelled'; id: number };
