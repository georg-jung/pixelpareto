/**
 * Thin wrapper around the WASM C ABI of crates/pixelpareto-wasm/src/lib.rs:
 *
 * 1. `pp_alloc(len)` → pointer; we copy the file into WASM memory.
 * 2. `pp_convert(input, len, settings, settingsLen)` takes ownership of the
 *    input and borrows the settings JSON (freed here with `pp_free`).
 *    0 = success, 1 = conversion error.
 * 3. `pp_result_*` expose the JPEG and a JSON document (the report, or
 *    `{code, message}`); `pp_result_clear()` frees them.
 *
 * Comparison view: `pp_preview_open` (owns the input like `pp_convert`),
 * `pp_preview_encode` (the JPEG in the bytes slot), `pp_preview_measure`
 * (borrows a JPEG), `pp_preview_keep` (sets the last encode aside as the
 * kept layer), `pp_preview_render` (RGBA in the bytes slot) and
 * `pp_preview_close`; see the module docs of the Rust crate.
 *
 * Imports (module "env"): `pp_now()`, `pp_progress(stage, fraction)`,
 * `pp_panic(ptr, len)`. Runs anywhere WebAssembly runs (worker or Node).
 */

import type { Settings } from '../settings/model';
import { toWireSettings } from '../settings/model';
import type { ConversionReport, Metrics, PreviewInfo, RenderRequest, WasmInfo } from './protocol';
import { RENDER_LAYERS } from './protocol';

interface Exports {
  memory: WebAssembly.Memory;
  pp_alloc(len: number): number;
  pp_free(ptr: number, len: number): void;
  pp_convert(input: number, inputLen: number, settings: number, settingsLen: number): number;
  pp_result_jpeg_ptr(): number;
  pp_result_jpeg_len(): number;
  pp_result_json_ptr(): number;
  pp_result_json_len(): number;
  pp_result_clear(): void;
  pp_info(): void;
  pp_preview_open(input: number, inputLen: number, color: number): number;
  pp_preview_encode(settings: number, settingsLen: number): number;
  pp_preview_render(
    layer: number,
    x: number,
    y: number,
    w: number,
    h: number,
    outW: number,
    outH: number,
    gain: number,
  ): number;
  pp_preview_measure(jpeg: number, jpegLen: number): number;
  pp_preview_keep(): number;
  pp_preview_close(): void;
}

/** A result of the comparison calls: the value, or an error code and message. */
export type PreviewResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export interface ConverterHooks {
  now(): number;
  progress(stage: number, fraction: number): void;
}

export type ConvertResult =
  { ok: true; jpeg: ArrayBuffer; report: ConversionReport } | { ok: false; code: string; message: string };

/** The instance trapped (panic, out of memory): it must not be used again. */
export class WasmCrash extends Error {
  constructor(
    message: string,
    readonly panic: string | null,
  ) {
    super(message);
    this.name = 'WasmCrash';
  }
}

/** Same limit as `MAX_FILE_BYTES` in crates/pixelpareto-core/src/decode.rs. */
export const MAX_INPUT_BYTES = 2_000_000_000;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export class Converter {
  private lastPanic: string | null = null;
  private dead = false;

  private constructor(private readonly x: Exports) {}

  /** Wrap already instantiated exports (tests use fakes). */
  static fromExports(exports: unknown): Converter {
    return new Converter(exports as Exports);
  }

  static async create(module: WebAssembly.Module, hooks: ConverterHooks): Promise<Converter> {
    let self: Converter | null = null;
    const imports = {
      env: {
        pp_now: () => hooks.now(),
        pp_progress: (stage: number, fraction: number) => hooks.progress(stage, fraction),
        pp_panic: (ptr: number, len: number) => {
          if (!self) return;
          const mem = new Uint8Array(self.x.memory.buffer, ptr >>> 0, len >>> 0);
          self.lastPanic = decoder.decode(mem.slice());
        },
      },
    };
    const instance = await WebAssembly.instantiate(module, imports);
    self = new Converter(instance.exports as unknown as Exports);
    return self;
  }

  get usable(): boolean {
    return !this.dead;
  }

  private readJson(): unknown {
    const ptr = this.x.pp_result_json_ptr() >>> 0;
    const len = this.x.pp_result_json_len() >>> 0;
    const text = decoder.decode(new Uint8Array(this.x.memory.buffer, ptr, len).slice());
    return JSON.parse(text);
  }

  info(): WasmInfo {
    this.x.pp_info();
    const info = this.readJson() as WasmInfo;
    this.x.pp_result_clear();
    return info;
  }

  private guard<T>(f: () => T): T {
    if (this.dead) throw new WasmCrash('The converter crashed earlier and must be restarted.', null);
    try {
      return f();
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError || e instanceof RangeError) {
        this.dead = true;
        const panic = this.lastPanic;
        this.lastPanic = null;
        throw new WasmCrash(panic ?? String((e as Error).message), panic);
      }
      throw e;
    }
  }

  /** Copy the input into a fresh WASM allocation; returns the pointer. */
  private async copyIn(input: Blob | ArrayBuffer | Uint8Array, len: number): Promise<{ ptr: number; len: number }> {
    const ptr = this.guard(() => this.x.pp_alloc(len) >>> 0);
    if (ptr === 0 && len > 0) {
      throw new OutOfMemory(len);
    }
    try {
      if (input instanceof Blob) {
        const reader = input.stream().getReader();
        try {
          let off = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (off + value.byteLength > len) {
              throw new DOMException('The file changed while it was read.', 'NotReadableError');
            }
            // Re-create the view each time: nothing grows memory here, but be safe.
            new Uint8Array(this.x.memory.buffer, ptr + off, value.byteLength).set(value);
            off += value.byteLength;
          }
          if (off !== len) throw new DOMException('The file changed while it was read.', 'NotReadableError');
        } catch (e) {
          await reader.cancel().catch(() => undefined);
          throw e;
        } finally {
          reader.releaseLock();
        }
      } else {
        const src = input instanceof Uint8Array ? input : new Uint8Array(input);
        new Uint8Array(this.x.memory.buffer, ptr, len).set(src);
      }
    } catch (e) {
      if (!this.dead) this.x.pp_free(ptr, len);
      throw e;
    }
    return { ptr, len };
  }

  /** Check the size limit and copy the input in, or explain why not. */
  private async load(
    input: Blob | ArrayBuffer | Uint8Array,
  ): Promise<{ ok: true; buf: { ptr: number; len: number } } | { ok: false; code: string; message: string }> {
    const len = input instanceof Blob ? input.size : input.byteLength;
    // Check the core's input limit before allocating anything (and before
    // the length could exceed what a wasm32 argument can carry).
    if (len > MAX_INPUT_BYTES) {
      return {
        ok: false,
        code: 'too-large',
        message: `Image is too large: the file is ${Math.round(len / 1048576)} MB; the limit is ${Math.round(MAX_INPUT_BYTES / 1048576)} MB.`,
      };
    }
    try {
      return { ok: true, buf: await this.copyIn(input, len) };
    } catch (e) {
      if (e instanceof OutOfMemory) {
        return {
          ok: false,
          code: 'out-of-memory',
          message: `Not enough memory to load this file (${Math.round(e.bytes / 1048576)} MB). Try fewer parallel workers.`,
        };
      }
      throw e;
    }
  }

  /** Copy settings JSON into WASM memory; null when out of memory. */
  private settingsIn(settings: Settings): { ptr: number; len: number } | null {
    const json = encoder.encode(JSON.stringify(toWireSettings(settings)));
    const ptr = this.guard(() => this.x.pp_alloc(json.byteLength) >>> 0);
    if (ptr === 0) return null;
    new Uint8Array(this.x.memory.buffer, ptr, json.byteLength).set(json);
    return { ptr, len: json.byteLength };
  }

  /** Read the JSON result (and the bytes slot on success), then clear it. */
  private takeResult<T>(status: number, bytes: boolean): PreviewResult<{ doc: T; bytes: ArrayBuffer | null }> {
    return this.guard(() => {
      try {
        const doc = this.readJson();
        if (status === 0) {
          let out: ArrayBuffer | null = null;
          if (bytes) {
            const ptr = this.x.pp_result_jpeg_ptr() >>> 0;
            const len = this.x.pp_result_jpeg_len() >>> 0;
            out = this.x.memory.buffer.slice(ptr, ptr + len);
          }
          return { ok: true, value: { doc: doc as T, bytes: out } } as const;
        }
        const err = doc as { code?: string; message?: string };
        return { ok: false, code: err.code ?? 'unknown', message: err.message ?? 'Conversion failed.' } as const;
      } finally {
        this.x.pp_result_clear();
      }
    });
  }

  /** Decode and prepare one image for the comparison view (replaces any open one). */
  async previewOpen(
    input: Blob | ArrayBuffer | Uint8Array,
    color: Settings['color'],
  ): Promise<PreviewResult<PreviewInfo>> {
    this.previewClose();
    const loaded = await this.load(input);
    if (!loaded.ok) return loaded;
    const { buf } = loaded;
    const status = this.guard(() => this.x.pp_preview_open(buf.ptr, buf.len, color === 'convertToSrgb' ? 1 : 0));
    const r = this.takeResult<PreviewInfo>(status, false);
    return r.ok ? { ok: true, value: r.value.doc } : r;
  }

  /** Encode the open image; the report carries metrics only in target mode. */
  previewEncode(settings: Settings): PreviewResult<{ report: ConversionReport; jpeg: ArrayBuffer }> {
    const s = this.settingsIn(settings);
    if (!s) return { ok: false, code: 'out-of-memory', message: 'Not enough memory.' };
    const status = this.guard(() => this.x.pp_preview_encode(s.ptr, s.len));
    this.guard(() => this.x.pp_free(s.ptr, s.len));
    const r = this.takeResult<ConversionReport>(status, true);
    return r.ok ? { ok: true, value: { report: r.value.doc, jpeg: r.value.bytes as ArrayBuffer } } : r;
  }

  /** PSNR and SSIMULACRA2 of a JPEG of the open image (slow: several times the encode). */
  previewMeasure(jpeg: ArrayBuffer): PreviewResult<Metrics> {
    const ptr = this.guard(() => this.x.pp_alloc(jpeg.byteLength) >>> 0);
    if (ptr === 0) return { ok: false, code: 'out-of-memory', message: 'Not enough memory.' };
    new Uint8Array(this.x.memory.buffer, ptr, jpeg.byteLength).set(new Uint8Array(jpeg));
    const status = this.guard(() => this.x.pp_preview_measure(ptr, jpeg.byteLength));
    this.guard(() => this.x.pp_free(ptr, jpeg.byteLength));
    const r = this.takeResult<Metrics>(status, false);
    return r.ok ? { ok: true, value: r.value.doc } : r;
  }

  /** Set the last encode aside as the `kept` render layer; the next encode fills `jpeg`. */
  previewKeep(): PreviewResult<null> {
    const status = this.guard(() => this.x.pp_preview_keep());
    const r = this.takeResult<unknown>(status, false);
    return r.ok ? { ok: true, value: null } : r;
  }

  /** RGBA display pixels (sRGB, 8-bit) of a region of the open image. */
  previewRender(req: RenderRequest): PreviewResult<ArrayBuffer> {
    const layer = RENDER_LAYERS.indexOf(req.layer);
    const ints = [req.x, req.y, req.w, req.h, req.outW, req.outH];
    if (layer < 0 || !ints.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff)) {
      return { ok: false, code: 'invalid-settings', message: 'Invalid render request.' };
    }
    const status = this.guard(() =>
      this.x.pp_preview_render(layer, req.x, req.y, req.w, req.h, req.outW, req.outH, req.gain),
    );
    const r = this.takeResult<unknown>(status, true);
    return r.ok ? { ok: true, value: r.value.bytes ?? new ArrayBuffer(0) } : r;
  }

  /** Free the comparison image. */
  previewClose(): void {
    if (this.dead) return;
    this.x.pp_preview_close();
  }

  async convert(input: Blob | ArrayBuffer | Uint8Array, settings: Settings): Promise<ConvertResult> {
    const loaded = await this.load(input);
    if (!loaded.ok) return loaded;
    const { buf } = loaded;
    // From here until pp_convert takes ownership, this code owns `buf`.
    // If this traps, the instance is discarded, so its allocator is not touched again.
    const s = this.settingsIn(settings);
    if (!s) {
      this.x.pp_free(buf.ptr, buf.len);
      return { ok: false, code: 'out-of-memory', message: 'Not enough memory. Try fewer parallel workers.' };
    }
    const status = this.guard(() => this.x.pp_convert(buf.ptr, buf.len, s.ptr, s.len));
    this.guard(() => this.x.pp_free(s.ptr, s.len));
    const r = this.takeResult<ConversionReport>(status, true);
    return r.ok ? { ok: true, jpeg: r.value.bytes ?? new ArrayBuffer(0), report: r.value.doc } : r;
  }
}

class OutOfMemory extends Error {
  constructor(readonly bytes: number) {
    super('out of memory');
  }
}
