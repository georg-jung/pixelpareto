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
 * Imports (module "env"): `pp_now()`, `pp_progress(stage, fraction)`,
 * `pp_panic(ptr, len)`. Runs anywhere WebAssembly runs (worker or Node).
 */

import type { Settings } from '../settings/model';
import { toWireSettings } from '../settings/model';
import type { ConversionReport, WasmInfo } from './protocol';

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
}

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

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export class Converter {
  private lastPanic: string | null = null;
  private dead = false;

  private constructor(private readonly x: Exports) {}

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

  /** Bytes of linear memory currently reserved by this instance. */
  get memoryBytes(): number {
    return this.x.memory.buffer.byteLength;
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
  private async copyIn(input: Blob | ArrayBuffer | Uint8Array): Promise<{ ptr: number; len: number }> {
    const len = input instanceof Blob ? input.size : input.byteLength;
    const ptr = this.guard(() => this.x.pp_alloc(len) >>> 0);
    if (ptr === 0 && len > 0) {
      throw new OutOfMemory(len);
    }
    try {
      if (input instanceof Blob) {
        const reader = input.stream().getReader();
        let off = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (off + value.byteLength > len)
            throw new DOMException('The file changed while it was read.', 'NotReadableError');
          // Re-create the view each time: nothing grows memory here, but be safe.
          new Uint8Array(this.x.memory.buffer, ptr + off, value.byteLength).set(value);
          off += value.byteLength;
        }
        if (off !== len) throw new DOMException('The file changed while it was read.', 'NotReadableError');
      } else {
        const src = input instanceof Uint8Array ? input : new Uint8Array(input);
        new Uint8Array(this.x.memory.buffer, ptr, len).set(src);
      }
    } catch (e) {
      this.x.pp_free(ptr, len);
      throw e;
    }
    return { ptr, len };
  }

  async convert(input: Blob | ArrayBuffer | Uint8Array, settings: Settings): Promise<ConvertResult> {
    let buf: { ptr: number; len: number };
    try {
      buf = await this.copyIn(input);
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
    const json = encoder.encode(JSON.stringify(toWireSettings(settings)));
    const sptr = this.guard(() => this.x.pp_alloc(json.byteLength) >>> 0);
    if (sptr === 0) {
      return { ok: false, code: 'out-of-memory', message: 'Not enough memory. Try fewer parallel workers.' };
    }
    new Uint8Array(this.x.memory.buffer, sptr, json.byteLength).set(json);

    const status = this.guard(() => this.x.pp_convert(buf.ptr, buf.len, sptr, json.byteLength));
    this.x.pp_free(sptr, json.byteLength);
    try {
      const doc = this.readJson();
      if (status === 0) {
        const ptr = this.x.pp_result_jpeg_ptr() >>> 0;
        const len = this.x.pp_result_jpeg_len() >>> 0;
        const jpeg = this.x.memory.buffer.slice(ptr, ptr + len);
        return { ok: true, jpeg, report: doc as ConversionReport };
      }
      const err = doc as { code?: string; message?: string };
      return { ok: false, code: err.code ?? 'unknown', message: err.message ?? 'Conversion failed.' };
    } finally {
      this.x.pp_result_clear();
    }
  }
}

class OutOfMemory extends Error {
  constructor(readonly bytes: number) {
    super('out of memory');
  }
}
