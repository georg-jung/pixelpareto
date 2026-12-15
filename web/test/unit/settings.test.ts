import { describe, expect, it } from 'vitest';
import {
  defaultPrefs,
  defaultSettings,
  effectiveChroma,
  resolveChroma,
  sanitizePrefs,
  sanitizeSettings,
  toWireSettings,
} from '../../src/settings/model';
import { applyPreset, detectPreset, PRESETS } from '../../src/settings/presets';
import { load, migrate, parseStored, STORAGE_KEY, type StorageLike, save, serialize } from '../../src/settings/store';

class MemStorage implements StorageLike {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe('settings model', () => {
  it('defaults match settings.rs', () => {
    expect(defaultSettings()).toEqual({
      quality: 90,
      chroma: 'auto',
      progressive: 'standard',
      effort: 'balanced',
      adaptiveQuantization: true,
      color: 'preserve',
      metadata: {
        icc: true,
        exif: true,
        location: false,
        xmp: true,
        editHistory: false,
        iptc: true,
        dpi: true,
        serialNumbers: false,
      },
      measure: 'off',
      targetSsimulacra2: null,
    });
  });

  it('wire format has exactly the Rust fields', () => {
    const wire = toWireSettings({ ...defaultSettings(), extra: 1 } as never);
    expect(Object.keys(wire).sort()).toEqual(
      [
        'adaptiveQuantization',
        'chroma',
        'color',
        'effort',
        'measure',
        'metadata',
        'progressive',
        'quality',
        'targetSsimulacra2',
      ].sort(),
    );
  });

  it('invalid fields fall back one by one', () => {
    const s = sanitizeSettings({
      quality: 0,
      chroma: '411',
      progressive: 'search',
      effort: 7,
      adaptiveQuantization: 'yes',
      color: 'convertToSrgb',
      metadata: { location: true, exif: 'no', gps: true },
      measure: 'full',
      unknown: true,
      targetSsimulacra2: 120,
    });
    expect(s.quality).toBe(90);
    expect(s.chroma).toBe('auto');
    expect(s.progressive).toBe('search');
    expect(s.effort).toBe('balanced');
    expect(s.adaptiveQuantization).toBe(true);
    expect(sanitizeSettings({ adaptiveQuantization: false }).adaptiveQuantization).toBe(true);
    expect(s.color).toBe('convertToSrgb');
    expect(s.metadata.location).toBe(true);
    expect(s.metadata.exif).toBe(true);
    expect('gps' in s.metadata).toBe(false);
    expect('unknown' in s).toBe(false);
    expect(s.measure).toBe('full');
    expect(s.targetSsimulacra2).toBeNull();
    expect(sanitizeSettings({ targetSsimulacra2: 85 }).targetSsimulacra2).toBe(85);
    expect(sanitizeSettings({ quality: 87.4 }).quality).toBe(87);
    for (const junk of [null, 'x', 42, []]) expect(sanitizeSettings(junk)).toEqual(defaultSettings());
  });

  it('prefs validation', () => {
    expect(sanitizePrefs({ workers: 4, existingPolicy: 'replace', recursive: true })).toEqual({
      workers: 4,
      existingPolicy: 'replace',
      recursive: true,
    });
    expect(sanitizePrefs({ workers: 0 }).workers).toBe('auto');
    expect(sanitizePrefs({ workers: 17 }).workers).toBe('auto');
    expect(sanitizePrefs({ workers: 2.5 }).workers).toBe('auto');
    expect(sanitizePrefs({ existingPolicy: 'overwrite' }).existingPolicy).toBe('skip');
    expect(sanitizePrefs('nope')).toEqual(defaultPrefs());
  });

  it('auto chroma follows quality, or the target in target mode', () => {
    expect(resolveChroma('auto', 85)).toBe('444');
    expect(resolveChroma('auto', 84)).toBe('420');
    expect(resolveChroma('422', 99)).toBe('422');
    expect(effectiveChroma({ ...defaultSettings(), quality: 60, targetSsimulacra2: 80 })).toBe('444');
    expect(effectiveChroma({ ...defaultSettings(), quality: 95, targetSsimulacra2: 70 })).toBe('420');
  });
});

describe('settings store', () => {
  it.each([
    ['replace', 'skip'],
    ['keepBoth', 'keepBoth'],
    ['skip', 'skip'],
  ] as const)('stores and restores %s as %s', (existingPolicy, expected) => {
    const prefs = { workers: 3, existingPolicy, recursive: true };
    const text = serialize({ settings: defaultSettings(), prefs });
    const stored = { ...prefs, existingPolicy: expected };
    expect(JSON.parse(text).prefs).toEqual(stored);
    expect(parseStored(text).prefs).toEqual(stored);
    expect(prefs.existingPolicy).toBe(existingPolicy);
  });

  it('loads Replace from older v1 documents as Skip without losing other preferences', () => {
    const prefs = { workers: 2, existingPolicy: 'replace', recursive: true };
    const text = JSON.stringify({ version: 1, settings: { quality: 70 }, prefs });
    expect(parseStored(text)).toMatchObject({
      settings: { quality: 70 },
      prefs: { ...prefs, existingPolicy: 'skip' },
    });
  });

  it('round-trips through storage', () => {
    const st = new MemStorage();
    const settings = { ...defaultSettings(), quality: 77, metadata: { ...defaultSettings().metadata, location: true } };
    const prefs = { workers: 3, existingPolicy: 'keepBoth' as const, recursive: true };
    save({ settings, prefs }, st);
    expect(JSON.parse(st.getItem(STORAGE_KEY) ?? '')).toMatchObject({ version: 1 });
    expect(load(st)).toEqual({ settings, prefs });
  });

  it('invalid JSON, other versions and wrong shapes give defaults', () => {
    const d = { settings: defaultSettings(), prefs: defaultPrefs() };
    expect(parseStored(null)).toEqual(d);
    expect(parseStored('{oops')).toEqual(d);
    expect(parseStored('"string"')).toEqual(d);
    expect(migrate({ version: 2, settings: { quality: 50 } })).toEqual(d);
    expect(migrate({ settings: { quality: 50 } })).toEqual(d);
    expect(migrate({ version: 1, settings: { quality: 50 }, prefs: null }).settings.quality).toBe(50);
  });

  it('serializes only settings and prefs', () => {
    const text = serialize({
      settings: { ...defaultSettings(), folder: 'secret' } as never,
      prefs: { ...defaultPrefs(), lastFolder: 'secret' } as never,
    });
    expect(text).not.toContain('secret');
  });

  it('survives storage that throws', () => {
    const broken: StorageLike = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('quota');
      },
      removeItem() {},
    };
    expect(load(broken).settings).toEqual(defaultSettings());
    expect(() => save({ settings: defaultSettings(), prefs: defaultPrefs() }, broken)).not.toThrow();
  });
});

describe('presets', () => {
  it('default settings are the Balanced preset', () => {
    expect(detectPreset(defaultSettings())).toBe('balanced');
  });

  it('applying a preset is detected and leaves metadata alone', () => {
    const base = {
      ...defaultSettings(),
      metadata: { ...defaultSettings().metadata, location: true },
      measure: 'full' as const,
      targetSsimulacra2: 85,
    };
    for (const p of PRESETS) {
      const s = applyPreset(base, p.id);
      expect(s.targetSsimulacra2).toBeNull();
      expect(detectPreset(s)).toBe(p.id);
      expect(s.metadata.location).toBe(true);
      expect(s.measure).toBe('full');
      expect(s.color).toBe('preserve');
    }
  });

  it('any manual change of a covered control is custom', () => {
    const b = applyPreset(defaultSettings(), 'fineDetail');
    expect(detectPreset({ ...b, quality: 93 })).toBe('custom');
    expect(detectPreset({ ...b, chroma: '420' })).toBe('custom');
    expect(detectPreset({ ...b, progressive: 'standard' })).toBe('custom');
    expect(detectPreset({ ...b, effort: 'fast' })).toBe('custom');
    expect(detectPreset({ ...b, measure: 'full' })).toBe('fineDetail');
    expect(detectPreset({ ...b, targetSsimulacra2: 85 })).toBe('custom');
  });

  it('preset values are as documented', () => {
    const v = Object.fromEntries(PRESETS.map((p) => [p.id, p.values]));
    expect(v.balanced).toMatchObject({ quality: 90, chroma: 'auto', progressive: 'standard', effort: 'balanced' });
    expect(v.highFidelity).toMatchObject({ quality: 95, chroma: '444', progressive: 'standard', effort: 'balanced' });
    expect(v.fineDetail).toMatchObject({ quality: 92, chroma: '444', progressive: 'search', effort: 'balanced' });
    expect(v.compact).toMatchObject({ quality: 80, chroma: '420', progressive: 'search', effort: 'balanced' });
  });
});
