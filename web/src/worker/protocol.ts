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
}

export interface SourceInfo {
  format: string;
  compression: string;
  bitsPerSample: number;
  colorModel: string;
  alphaFlattened: boolean;
  warnings: string[];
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
  metrics: { psnr: number | null; ssimulacra2: number } | null;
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
  | { type: 'done'; id: number; jpeg: ArrayBuffer; report: ConversionReport; memoryBytes: number }
  | { type: 'failed'; id: number; code: string; message: string; memoryBytes: number };
