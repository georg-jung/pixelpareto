/**
 * The real WASM module, driven through the same wrapper the worker uses.
 * Skipped when web/src/wasm/pixelpareto.wasm has not been built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/settings/model';
import { Converter } from '../../src/worker/wasm';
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

  it('returns error codes for bad input and settings', async () => {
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
