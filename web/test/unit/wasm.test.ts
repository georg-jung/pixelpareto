/**
 * The real WASM module, driven through the same wrapper the worker uses.
 * Skipped when web/src/wasm/pixelpareto.wasm has not been built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateJobBytes } from '../../src/batch/memory';
import { defaultSettings } from '../../src/settings/model';
import { Converter, WasmCrash } from '../../src/worker/wasm';
import { makeTiff, notAnImage, truncatedTiff } from '../support/tiff';

const wasmPath = fileURLToPath(new URL('../../src/wasm/pixelpareto.wasm', import.meta.url));
const have = existsSync(wasmPath);

describe.skipIf(!have)('wasm converter', () => {
  const load = async (progress: [number, number][] = []) =>
    Converter.create(new WebAssembly.Module(readFileSync(wasmPath)), {
      now: () => performance.now(),
      progress: (s, f) => progress.push([s, f]),
    });

  it('reports build info with SIMD', async () => {
    const c = await load();
    const info = c.info();
    expect(info.simd128).toBe(true);
    expect(info.encoder).toMatch(/zenjpeg/);
  });

  it('converts a 16-bit TIFF from a Blob and from bytes', async () => {
    const progress: [number, number][] = [];
    const c = await load(progress);
    const tiff = makeTiff({ width: 96, height: 64 });
    for (const input of [new Blob([tiff]), tiff.slice().buffer]) {
      const r = await c.convert(input, { ...defaultSettings(), measure: 'full' });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const j = new Uint8Array(r.jpeg);
      expect([j[0], j[1]]).toEqual([0xff, 0xd8]);
      expect([j[j.length - 2], j[j.length - 1]]).toEqual([0xff, 0xd9]);
      expect(r.report.output.width).toBe(96);
      expect(r.report.output.bytes).toBe(j.length);
      expect(r.report.input.bitsPerSample).toBe(16);
      expect(r.report.output.encode.chroma).toBe('444');
      expect(r.report.metrics?.ssimulacra2).toBeGreaterThan(50);
    }
    expect(progress.some(([s]) => s === 2)).toBe(true);
  });

  it('rejects oversized input before allocating, and invalid settings documents', async () => {
    const c = await load();
    const huge = new Blob([new Uint8Array(8)]);
    Object.defineProperty(huge, 'size', { value: 2_000_000_001 });
    expect(await c.convert(huge, defaultSettings())).toMatchObject({ ok: false, code: 'too-large' });
    const bad = await c.convert(makeTiff({ width: 8, height: 8 }), { ...defaultSettings(), quality: 0 });
    expect(bad).toMatchObject({ ok: false, code: 'invalid-settings' });
    // The instance stays usable afterwards.
    expect((await c.convert(makeTiff({ width: 8, height: 8 }), defaultSettings())).ok).toBe(true);
  });

  it('returns error codes for bad input', async () => {
    const c = await load();
    const bad = await c.convert(notAnImage(), defaultSettings());
    expect(bad).toMatchObject({ ok: false, code: 'unsupported-format' });
    const trunc = await c.convert(truncatedTiff(), defaultSettings());
    expect(trunc.ok).toBe(false);
    const ok = await c.convert(makeTiff({ width: 16, height: 16, bits: 8, channels: 1 }), defaultSettings());
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.report.output.encode.chroma).toBeNull();
  });

  it.each([
    ['plain', defaultSettings()],
    ['measure', { ...defaultSettings(), measure: 'full' as const }],
    ['target', { ...defaultSettings(), targetSsimulacra2: 85 }],
  ] as const)(
    'stays within the memory estimate for a %s conversion, also when reused',
    async (mode, settings) => {
      // Small enough for a unit test; scripts/measure-wasm-memory.mjs checks 6–100 MP.
      const c = await load();
      const width = 1200;
      const height = 800;
      const tiff = makeTiff({ width, height, seed: 7 });
      const sizes: number[] = [];
      for (let i = 0; i < 3; i++) {
        expect((await c.convert(tiff, settings)).ok).toBe(true);
        sizes.push(c.memoryBytes);
      }
      expect(Math.max(...sizes)).toBeLessThanOrEqual(estimateJobBytes(width * height, mode));
      // WASM memory only grows.
      expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    },
    60_000,
  );
});

describe('wasm wrapper ownership (fake exports)', () => {
  it('frees the input when the settings allocation fails', async () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const freed: [number, number][] = [];
    let allocs = 0;
    const c = Converter.fromExports({
      memory,
      pp_alloc: (len: number) => (++allocs === 1 ? 1024 + 0 * len : 0),
      pp_free: (ptr: number, len: number) => freed.push([ptr, len]),
      pp_convert: () => {
        throw new Error('must not be called');
      },
      pp_result_jpeg_ptr: () => 0,
      pp_result_jpeg_len: () => 0,
      pp_result_json_ptr: () => 0,
      pp_result_json_len: () => 0,
      pp_result_clear: () => undefined,
      pp_info: () => undefined,
    });
    const r = await c.convert(new Uint8Array([1, 2, 3, 4]), defaultSettings());
    expect(r).toMatchObject({ ok: false, code: 'out-of-memory' });
    expect(freed).toEqual([[1024, 4]]);
  });

  it('a trap retires the instance and reports the panic message', async () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const c = Converter.fromExports({
      memory,
      pp_alloc: () => 2048,
      pp_free: () => undefined,
      pp_convert: () => {
        throw new WebAssembly.RuntimeError('unreachable');
      },
      pp_result_jpeg_ptr: () => 0,
      pp_result_jpeg_len: () => 0,
      pp_result_json_ptr: () => 0,
      pp_result_json_len: () => 0,
      pp_result_clear: () => undefined,
      pp_info: () => undefined,
    });
    await expect(c.convert(new Uint8Array([1]), defaultSettings())).rejects.toBeInstanceOf(WasmCrash);
    expect(c.usable).toBe(false);
  });
});
