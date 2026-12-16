/**
 * The real WASM modules (both builds of scripts/build-wasm.sh), driven
 * through the same wrapper the worker uses. Skipped when not built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/settings/model';
import { Converter, WasmCrash } from '../../src/worker/wasm';
import { makeTiff, notAnImage, truncatedTiff } from '../support/tiff';

const builds = [
  { name: 'pixelpareto.wasm', relaxed: false },
  { name: 'pixelpareto-relaxed.wasm', relaxed: true },
].map((b) => {
  const wasmPath = fileURLToPath(new URL(`../../src/wasm/${b.name}`, import.meta.url));
  return { ...b, wasmPath, have: existsSync(wasmPath) };
});

for (const { name, wasmPath, relaxed, have } of builds)
  describe.skipIf(!have)(`wasm converter (${name})`, () => {
    const load = async (progress: [number, number][] = []) =>
      Converter.create(new WebAssembly.Module(readFileSync(wasmPath)), {
        now: () => performance.now(),
        progress: (s, f) => progress.push([s, f]),
      });

    it('reports build info with SIMD', async () => {
      const c = await load();
      const info = c.info();
      expect(info.simd128).toBe(true);
      expect(info.relaxedSimd).toBe(relaxed);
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
  });

for (const { name, wasmPath, have } of builds)
  describe.skipIf(!have)(`wasm comparison (preview) calls (${name})`, () => {
    const load = async () =>
      Converter.create(new WebAssembly.Module(readFileSync(wasmPath)), {
        now: () => performance.now(),
        progress: () => undefined,
      });

    it('encodes exactly what a batch writes and measures the same', async () => {
      const c = await load();
      const tiff = makeTiff({ width: 96, height: 64, seed: 3 });
      const settings = { ...defaultSettings(), quality: 70 };
      const info = await c.previewOpen(new Blob([tiff]), 'preserve');
      expect(info).toMatchObject({
        ok: true,
        value: { width: 96, height: 64, bitsPerSample: 16, displayConverted: false },
      });
      const e = c.previewEncode(settings);
      expect(e.ok).toBe(true);
      if (!e.ok) return;
      expect(e.value.report.metrics).toBeNull();
      const batch = await c.convert(tiff, { ...settings, measure: 'full' });
      expect(batch.ok).toBe(true);
      if (!batch.ok) return;
      expect(new Uint8Array(e.value.jpeg)).toEqual(new Uint8Array(batch.jpeg));
      // Measured in another instance, as the view does.
      const measurer = await load();
      expect((await measurer.previewOpen(new Blob([tiff]), 'preserve')).ok).toBe(true);
      const m = measurer.previewMeasure(e.value.jpeg);
      expect(m).toEqual({ ok: true, value: batch.report.metrics });
    });

    it('returns RGBA of the requested size, and refuses requests the ABI cannot carry', async () => {
      // Render behaviour itself is tested in preview.rs; this covers the wrapper.
      const c = await load();
      await c.previewOpen(makeTiff({ width: 40, height: 30 }), 'preserve');
      const full = c.previewRender({ layer: 'source', x: 0, y: 0, w: 40, h: 30, outW: 20, outH: 15, gain: 1 });
      expect(full.ok && full.value.byteLength).toBe(20 * 15 * 4);
      for (const bad of [{ outW: -1 }, { outW: 1.5 }, { x: 2 ** 32 }]) {
        const r = c.previewRender({ layer: 'source', x: 0, y: 0, w: 40, h: 30, outW: 4, outH: 4, gain: 1, ...bad });
        expect(r, JSON.stringify(bad)).toMatchObject({ ok: false, code: 'invalid-settings' });
      }
      c.previewClose();
      expect(c.previewMeasure(new ArrayBuffer(4)).ok).toBe(false);
      expect(c.usable).toBe(true);
    });

    it('keeps one encode as the kept layer while the next fills the JPEG layer', async () => {
      const c = await load();
      await c.previewOpen(makeTiff({ width: 40, height: 30, seed: 4 }), 'preserve');
      const render = (layer: 'jpeg' | 'kept') =>
        c.previewRender({ layer, x: 0, y: 0, w: 40, h: 30, outW: 40, outH: 30, gain: 1 });
      const bytes = (r: ReturnType<typeof render>) => (r.ok ? [...new Uint8Array(r.value)] : null);
      expect(c.previewKeep()).toMatchObject({ ok: false, code: 'invalid-settings' });
      expect(render('kept')).toMatchObject({ ok: false, code: 'invalid-settings' });
      expect(c.previewEncode({ ...defaultSettings(), quality: 30 }).ok).toBe(true);
      const low = bytes(render('jpeg'));
      expect(c.previewKeep()).toEqual({ ok: true, value: null });
      expect(render('jpeg').ok).toBe(false);
      expect(c.previewEncode({ ...defaultSettings(), quality: 95 }).ok).toBe(true);
      expect(bytes(render('kept'))).toEqual(low);
      expect(bytes(render('jpeg'))).not.toEqual(low);
      expect(c.usable).toBe(true);
    });

    it('reports bad files like a conversion does', async () => {
      const c = await load();
      expect(await c.previewOpen(notAnImage(), 'preserve')).toMatchObject({ ok: false, code: 'unsupported-format' });
      const huge = new Blob([new Uint8Array(8)]);
      Object.defineProperty(huge, 'size', { value: 2_000_000_001 });
      expect(await c.previewOpen(huge, 'preserve')).toMatchObject({ ok: false, code: 'too-large' });
    });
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
