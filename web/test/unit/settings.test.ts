import { describe, expect, it } from 'vitest';
import sharedDefaults from '../../../testdata/default-settings.json';
import {
  defaultPrefs,
  defaultSettings,
  EDITOR_VALUES,
  effectiveChroma,
  resolveChroma,
  type Settings,
  sanitizePrefs,
  sanitizeSettings,
  toWireSettings,
} from '../../src/settings/model';
import {
  applyMetadataPreset,
  applyPreset,
  applySpeed,
  applyStop,
  DETAIL_STOPS,
  describeEncoder,
  describeSpeed,
  detectMetadataPreset,
  detectPreset,
  detectSpeed,
  detectStop,
  isLegacyDefault,
  METADATA_PRESETS,
  metadataPreset,
  nearestStop,
  PRESETS,
  presetMeta,
  SPEEDS,
  simpleSweetSpot,
  sizeText,
  stopLabel,
  stopMeta,
  sweetSpotStop,
  typicalMb,
  vsBalanced,
} from '../../src/settings/presets';
import {
  load,
  migrate,
  parseStored,
  STORAGE_KEY,
  STORAGE_VERSION,
  type StorageLike,
  save,
  serialize,
} from '../../src/settings/store';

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
  it('defaults match settings.rs Settings::default() (shared vector) and are the Balanced preset', () => {
    expect(toWireSettings(defaultSettings())).toEqual(sharedDefaults);
    expect(defaultSettings()).toEqual({
      quality: 87,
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
        copyright: true,
        people: false,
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
    expect(s.quality).toBe(87);
    expect(s.chroma).toBe('auto');
    expect(s.progressive).toBe('search');
    expect(s.effort).toBe('balanced');
    expect(s.adaptiveQuantization).toBe(true);
    expect(sanitizeSettings({ adaptiveQuantization: false }).adaptiveQuantization).toBe(true);
    expect(s.color).toBe('convertToSrgb');
    expect(s.metadata.location).toBe(true);
    expect(s.metadata.exif).toBe(true);
    expect(s.metadata.copyright).toBe(true);
    expect(sanitizeSettings({ metadata: { copyright: false } }).metadata.copyright).toBe(false);
    expect(s.metadata.people).toBe(false);
    expect(sanitizeSettings({ metadata: { people: true } }).metadata.people).toBe(true);
    expect('gps' in s.metadata).toBe(false);
    expect('unknown' in s).toBe(false);
    expect(s.measure).toBe('full');
    expect(s.targetSsimulacra2).toBeNull();
    expect(sanitizeSettings({ targetSsimulacra2: 85 }).targetSsimulacra2).toBe(85);
    expect(sanitizeSettings({ quality: 87.4 }).quality).toBe(87);
    for (const junk of [null, 'x', 42, []]) expect(sanitizeSettings(junk)).toEqual(defaultSettings());
  });

  it('prefs validation', () => {
    expect(sanitizePrefs({ workers: 4, existingPolicy: 'replace', recursive: true, level: 'photographer' })).toEqual({
      workers: 4,
      existingPolicy: 'replace',
      recursive: true,
      level: 'photographer',
      sweetSpot: null,
      sweetSpotPhotos: null,
      inviteDismissed: false,
      editor: 'lightroomClassic',
      desktopNoteDismissed: false,
    });
    expect(sanitizePrefs({ level: 'guru' }).level).toBe('simple');
    expect(sanitizePrefs({ inviteDismissed: true }).inviteDismissed).toBe(true);
    expect(sanitizePrefs({ inviteDismissed: 'yes' }).inviteDismissed).toBe(false);
    expect(sanitizePrefs({ desktopNoteDismissed: true }).desktopNoteDismissed).toBe(true);
    expect(sanitizePrefs({ desktopNoteDismissed: 1 }).desktopNoteDismissed).toBe(false);
    expect(sanitizePrefs({ workers: 0 }).workers).toBe('auto');
    expect(sanitizePrefs({ workers: 17 }).workers).toBe('auto');
    expect(sanitizePrefs({ workers: 2.5 }).workers).toBe('auto');
    expect(sanitizePrefs({ existingPolicy: 'overwrite' }).existingPolicy).toBe('skip');
    // The sweet spot: an integer quality (store.ts then keeps only a stop).
    expect(sanitizePrefs({ sweetSpot: 83 }).sweetSpot).toBe(83);
    for (const junk of [0, 101, 82.5, '82', Number.NaN])
      expect(sanitizePrefs({ sweetSpot: junk }).sweetSpot).toBeNull();
    // How many photos it rests on: an integer from 1 to 5.
    for (const n of [1, 3, 5]) expect(sanitizePrefs({ sweetSpotPhotos: n }).sweetSpotPhotos).toBe(n);
    for (const junk of [0, 6, 2.5, '2', null, Number.NaN])
      expect(sanitizePrefs({ sweetSpotPhotos: junk }).sweetSpotPhotos).toBeNull();
    expect(sanitizePrefs('nope')).toEqual(defaultPrefs());
  });

  it('editor validation: one of the known editors, else Lightroom Classic', () => {
    for (const editor of EDITOR_VALUES) expect(sanitizePrefs({ editor }).editor).toBe(editor);
    for (const junk of ['Lightroom Classic', 'photoshop', '', 0, null, true, ['darktable'], { v: 'darktable' }])
      expect(sanitizePrefs({ editor: junk }).editor, JSON.stringify(junk)).toBe('lightroomClassic');
    expect(defaultPrefs().editor).toBe('lightroomClassic');
  });

  it('auto chroma follows quality, or the target in target mode', () => {
    expect(resolveChroma('auto', 85)).toBe('444');
    expect(resolveChroma('auto', 84)).toBe('420');
    expect(resolveChroma('422', 99)).toBe('422');
    expect(effectiveChroma({ ...defaultSettings(), chroma: 'auto', quality: 60, targetSsimulacra2: 80 })).toBe('444');
    expect(effectiveChroma({ ...defaultSettings(), chroma: 'auto', quality: 95, targetSsimulacra2: 70 })).toBe('420');
  });
});

describe('settings store', () => {
  it.each(['replace', 'keepBoth', 'skip'] as const)('stores and restores %s', (existingPolicy) => {
    const prefs = {
      workers: 3,
      existingPolicy,
      recursive: true,
      level: 'expert' as const,
      sweetSpot: null,
      sweetSpotPhotos: null,
      inviteDismissed: true,
      editor: 'darktable' as const,
      desktopNoteDismissed: true,
    };
    const text = serialize({ settings: defaultSettings(), prefs });
    expect(JSON.parse(text).prefs).toEqual(prefs);
    expect(parseStored(text).prefs).toEqual(prefs);
  });

  it('round-trips through storage', () => {
    const st = new MemStorage();
    const settings = { ...defaultSettings(), quality: 77, metadata: { ...defaultSettings().metadata, location: true } };
    const prefs = {
      workers: 3,
      existingPolicy: 'keepBoth' as const,
      recursive: true,
      level: 'photographer' as const,
      sweetSpot: 82,
      sweetSpotPhotos: 4,
      inviteDismissed: false,
      editor: 'captureOne' as const,
      desktopNoteDismissed: false,
    };
    save({ settings, prefs }, st);
    expect(JSON.parse(st.getItem(STORAGE_KEY) ?? '')).toMatchObject({ version: 2, prefs: { level: 'photographer' } });
    expect(load(st)).toEqual({ settings, prefs });
  });

  it('remembers the sweet spot as a stop quality only; anything else is ignored', () => {
    const doc = (sweetSpot: unknown) => ({ version: 2, settings: {}, prefs: { level: 'simple', sweetSpot } });
    for (const { quality } of DETAIL_STOPS) expect(migrate(doc(quality)).prefs.sweetSpot).toBe(quality);
    for (const junk of [83, 0, 101, 82.5, '82', null, true, { q: 82 }]) {
      expect(migrate(doc(junk)).prefs.sweetSpot, JSON.stringify(junk)).toBeNull();
    }
    // Documents from before the sweet spot (same version) and version 1 have none.
    expect(migrate({ version: 2, settings: {}, prefs: { level: 'expert' } }).prefs.sweetSpot).toBeNull();
    expect(migrate({ version: 1, settings: {}, prefs: { sweetSpot: 82 } }).prefs.sweetSpot).toBeNull();
    // Only the number is stored.
    const text = serialize({ settings: defaultSettings(), prefs: { ...defaultPrefs(), sweetSpot: 82 } });
    expect(JSON.parse(text).prefs).toEqual({ ...defaultPrefs(), sweetSpot: 82 });
    expect(parseStored(text).prefs.sweetSpot).toBe(82);
  });

  it('remembers how many photos the sweet spot rests on, only with a sweet spot', () => {
    const doc = (sweetSpot: unknown, sweetSpotPhotos?: unknown) => ({
      version: 2,
      settings: {},
      prefs: { level: 'simple', sweetSpot, sweetSpotPhotos },
    });
    expect(migrate(doc(82, 4)).prefs).toMatchObject({ sweetSpot: 82, sweetSpotPhotos: 4 });
    // From before the calibration (or invalid): found on one photo.
    for (const junk of [undefined, 0, 6, 2.5, '3']) {
      expect(migrate(doc(82, junk)).prefs.sweetSpotPhotos, JSON.stringify(junk)).toBe(1);
    }
    // No (valid) sweet spot: none.
    expect(migrate(doc(null, 3)).prefs.sweetSpotPhotos).toBeNull();
    expect(migrate(doc(83, 3)).prefs.sweetSpotPhotos).toBeNull();
    expect(migrate({ version: 1, settings: {}, prefs: { sweetSpot: 82, sweetSpotPhotos: 3 } }).prefs).toMatchObject({
      sweetSpot: null,
      sweetSpotPhotos: null,
    });
    const prefs = { ...defaultPrefs(), sweetSpot: 82, sweetSpotPhotos: 3 };
    const text = serialize({ settings: defaultSettings(), prefs });
    expect(JSON.parse(text).prefs).toEqual(prefs);
    expect(parseStored(text).prefs).toEqual(prefs);
  });

  it('invalid JSON, unknown versions and wrong shapes give defaults; newer versions are read field by field', () => {
    const d = { settings: defaultSettings(), prefs: defaultPrefs() };
    expect(parseStored(null)).toEqual(d);
    expect(parseStored('{oops')).toEqual(d);
    expect(parseStored('"string"')).toEqual(d);
    expect(migrate({ settings: { quality: 50 } })).toEqual(d);
    expect(migrate({ version: 0, settings: { quality: 50 } })).toEqual(d);
    const newer = migrate({ version: 3, settings: { quality: 50, future: 1 }, prefs: { level: 'expert', x: 2 } });
    expect(newer.settings).toEqual({ ...defaultSettings(), quality: 50 });
    expect(newer.prefs).toEqual({ ...defaultPrefs(), level: 'expert' });
    expect(migrate({ version: 1, settings: { quality: 50 }, prefs: null }).settings.quality).toBe(50);
    expect(migrate({ version: 2, settings: { quality: 50 }, prefs: null }).settings.quality).toBe(50);
  });

  it('the level is stored with the preferences and never touches the settings', () => {
    const settings = { ...defaultSettings(), quality: 88, effort: 'fast' as const, measure: 'full' as const };
    const docs = (['simple', 'photographer', 'expert'] as const).map((level) =>
      JSON.parse(serialize({ settings, prefs: { ...defaultPrefs(), level } })),
    );
    expect(docs.map((d) => d.prefs.level)).toEqual(['simple', 'photographer', 'expert']);
    for (const d of docs) expect(parseStored(JSON.stringify(d)).settings).toEqual(settings);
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

describe('migration from version 1', () => {
  /** Version 1 had no `copyright` or `people` switch. */
  const { copyright: _, people: _p, ...v1Metadata } = defaultSettings().metadata;
  /** A version-1 document as the old app wrote it (every field present, no `copyright` or `people`). */
  const v1 = (settings: Partial<Settings>, prefs: Record<string, unknown> = {}) => {
    const { copyright: _c, people: _q, ...metadata } = { ...v1Metadata, ...settings.metadata };
    return {
      version: 1,
      settings: { ...defaultSettings(), ...settings, metadata },
      prefs: { workers: 'auto', existingPolicy: 'skip', recursive: false, ...prefs },
    };
  };
  /** What a version-1 document's settings become: `copyright` from its containers, people removed (none was Personal library). */
  const migrated = (doc: ReturnType<typeof v1>): Settings => {
    const m = doc.settings.metadata;
    return { ...doc.settings, metadata: { ...m, copyright: m.exif || m.xmp || m.iptc, people: false } };
  };
  const oldDefaults: Partial<Settings> = { quality: 90, chroma: 'auto', progressive: 'standard', effort: 'balanced' };

  it('no stored document: Simple with defaults', () => {
    expect(STORAGE_VERSION).toBe(2);
    expect(parseStored(null)).toEqual({ settings: defaultSettings(), prefs: { ...defaultPrefs(), level: 'simple' } });
  });

  it('settings equal to a new preset (effective chroma) with default metadata: Simple', () => {
    // 'auto' at Q87 resolves to 4:4:4 = Balanced.
    for (const settings of [{ quality: 87, chroma: 'auto' as const }, applyPreset(defaultSettings(), 'smaller')]) {
      const m = migrate(v1(settings));
      expect(m.prefs.level).toBe('simple');
      expect(m.settings).toEqual(migrated(v1(settings)));
      expect(m.settings.metadata).toEqual(defaultSettings().metadata);
    }
  });

  it('missing fields of a version-1 document take the defaults of that time', () => {
    const m = migrate({ version: 1, settings: { quality: 80 }, prefs: {} });
    expect(m.settings).toMatchObject({ quality: 80, chroma: 'auto', progressive: 'standard', effort: 'balanced' });
    expect(migrate({ version: 1, settings: {}, prefs: {} }).settings.quality).toBe(90);
    expect(migrate({ version: 1, settings: { chroma: '420' }, prefs: {} }).settings).toMatchObject({
      quality: 90,
      chroma: '420',
    });
  });

  it('the old defaults (Q90 auto) open in Simple, kept exactly (shown as Custom)', () => {
    const m = migrate(v1(oldDefaults));
    expect(m.prefs.level).toBe('simple');
    expect(m.settings).toMatchObject({ ...oldDefaults, adaptiveQuantization: true });
    expect(detectPreset(m.settings)).toBe('custom');
    expect(isLegacyDefault(m.settings)).toBe(true);
    // Old defaults with anything else non-default are Expert.
    expect(migrate(v1({ ...oldDefaults, measure: 'full' })).prefs.level).toBe('expert');
    expect(migrate(v1({ ...oldDefaults, effort: 'fast' })).prefs.level).toBe('expert');
    // Simple does not show color, so a conversion to sRGB opens in Expert.
    expect(migrate(v1({ ...oldDefaults, color: 'convertToSrgb' })).prefs.level).toBe('expert');
    expect(migrate(v1({ quality: 87, color: 'convertToSrgb' })).prefs.level).toBe('expert');
  });

  it('anything else opens in Expert with the settings kept exactly', () => {
    const cases: Partial<Settings>[] = [
      { quality: 81, chroma: '422', progressive: 'search', effort: 'fast' },
      { metadata: { ...defaultSettings().metadata, location: true } },
      { measure: 'full' },
      { targetSsimulacra2: 85 },
    ];
    for (const settings of cases) {
      const doc = v1(settings, { existingPolicy: 'replace', workers: 3, recursive: true });
      const m = migrate(JSON.parse(JSON.stringify(doc)));
      expect(m.prefs).toEqual({
        workers: 3,
        existingPolicy: 'replace',
        recursive: true,
        level: 'expert',
        sweetSpot: null,
        sweetSpotPhotos: null,
        inviteDismissed: false,
        editor: 'lightroomClassic',
        desktopNoteDismissed: false,
      });
      expect(m.settings).toEqual(migrated(doc));
    }
  });

  it('copyright is kept where any of EXIF, XMP or IPTC was kept', () => {
    const meta = (exif: boolean, xmp: boolean, iptc: boolean) =>
      migrate(v1({ metadata: { ...defaultSettings().metadata, exif, xmp, iptc } })).settings.metadata;
    expect(meta(true, true, true).copyright).toBe(true);
    expect(meta(true, false, false).copyright).toBe(true);
    expect(meta(false, true, false).copyright).toBe(true);
    expect(meta(false, false, true).copyright).toBe(true);
    expect(meta(false, false, false)).toMatchObject({ exif: false, xmp: false, iptc: false, copyright: false });
    // Missing metadata meant the defaults of that time: all three on.
    expect(migrate({ version: 1, settings: {}, prefs: {} }).settings.metadata.copyright).toBe(true);
    // Default metadata stays default (Simple), anything else opens in Expert.
    expect(migrate(v1(oldDefaults)).prefs.level).toBe('simple');
    expect(migrate(v1({ ...oldDefaults, metadata: meta(false, false, false) })).prefs.level).toBe('expert');
  });

  it('a version-2 document without copyright takes the default, field by field', () => {
    const { copyright: _c, ...metadata } = { ...defaultSettings().metadata, exif: false, xmp: false, iptc: false };
    const m = migrate({ version: 2, settings: { ...defaultSettings(), metadata }, prefs: {} });
    expect(m.settings.metadata.copyright).toBe(true);
  });

  it('a document without people keeps them only where it is otherwise Personal library', () => {
    const { people: _p, ...photography } = defaultSettings().metadata;
    const personal = { ...photography, location: true, serialNumbers: true };
    const v2 = (metadata: object) => migrate({ version: 2, settings: { ...defaultSettings(), metadata }, prefs: {} });
    expect(v2(photography).settings.metadata.people).toBe(false);
    expect(v2(personal).settings.metadata).toEqual({ ...metadataPreset('personal'), location: true });
    // GPS is not part of the preset: Personal library with GPS off too.
    expect(v2({ ...personal, location: false }).settings.metadata.people).toBe(true);
    expect(v2({ ...personal, editHistory: true }).settings.metadata.people).toBe(false);
    // A stored value is kept as it is.
    expect(v2({ ...personal, people: false }).settings.metadata.people).toBe(false);
    expect(v2({ ...photography, people: true }).settings.metadata.people).toBe(true);
    // Version 1 had no people either.
    const m = migrate(v1({ metadata: { ...defaultSettings().metadata, location: true, serialNumbers: true } }));
    expect(m.settings.metadata).toEqual({ ...metadataPreset('personal'), location: true });
  });

  it('the migrated document is written as version 2 and reads back the same', () => {
    const m = migrate(v1(oldDefaults));
    const again = parseStored(serialize(m));
    expect(again).toEqual(m);
    expect(JSON.parse(serialize(m)).version).toBe(2);
  });
});

describe('presets', () => {
  it('default settings are the Balanced preset', () => {
    expect(detectPreset(defaultSettings())).toBe('balanced');
  });

  it('applying a preset is detected and leaves metadata, color and measurement alone', () => {
    const base = {
      ...defaultSettings(),
      metadata: { ...defaultSettings().metadata, location: true },
      color: 'convertToSrgb' as const,
      measure: 'full' as const,
      targetSsimulacra2: 85,
    };
    for (const p of PRESETS) {
      const s = applyPreset(base, p.id);
      expect(s.targetSsimulacra2).toBeNull();
      expect(detectPreset(s)).toBe(p.id);
      expect(s.metadata.location).toBe(true);
      expect(s.measure).toBe('full');
      expect(s.color).toBe('convertToSrgb');
    }
  });

  it('detection compares effective chroma', () => {
    expect(detectPreset({ ...defaultSettings(), chroma: 'auto' })).toBe('balanced'); // Q87 auto → 4:4:4
    expect(detectPreset({ ...applyPreset(defaultSettings(), 'smaller'), chroma: 'auto' })).toBe('smaller'); // Q78 → 4:2:0
    expect(detectPreset({ ...applyPreset(defaultSettings(), 'smaller'), chroma: '444' })).toBe('custom');
  });

  it('any manual change of a covered control is custom; measurement is not covered', () => {
    const b = applyPreset(defaultSettings(), 'extra');
    expect(detectPreset({ ...b, quality: 93 })).toBe('custom');
    expect(detectPreset({ ...b, chroma: '420' })).toBe('custom');
    expect(detectPreset({ ...b, progressive: 'search' })).toBe('custom');
    expect(detectPreset({ ...b, effort: 'fast' })).toBe('custom');
    expect(detectPreset({ ...b, measure: 'full' })).toBe('extra');
    expect(detectPreset({ ...b, targetSsimulacra2: 85 })).toBe('custom');
  });

  it('preset values are as documented', () => {
    const v = Object.fromEntries(PRESETS.map((p) => [p.id, p.values]));
    expect(v.smaller).toEqual({ quality: 78, chroma: 'auto', progressive: 'standard', effort: 'balanced' });
    expect(v.balanced).toEqual({ quality: 87, chroma: 'auto', progressive: 'standard', effort: 'balanced' });
    expect(v.extra).toEqual({ quality: 95, chroma: 'auto', progressive: 'standard', effort: 'balanced' });
    // Automatic chroma resolves to what the benchmark measured.
    expect(PRESETS.map((p) => presetMeta(p.values))).toEqual(['Q78 · 4:2:0', 'Q87 · 4:4:4', 'Q95 · 4:4:4']);
    expect(PRESETS.map((p) => p.name)).toEqual(['Smaller files', 'Balanced', 'Extra detail']);
  });

  it('typical sizes come from the one stop table and are compared with Balanced', () => {
    expect(PRESETS.map((p) => sizeText(typicalMb(p.values) as number))).toEqual(['≈2.4 MB', '≈3.8 MB', '≈6.8 MB']);
    // Sizes grow to the right; percentages are derived from the table, rounded.
    expect(DETAIL_STOPS.map((d) => d.mb)).toEqual([...DETAIL_STOPS.map((d) => d.mb)].sort((a, b) => a - b));
    expect(vsBalanced(2.37)).toBe('38\u00a0%\u00a0smaller\u00a0than\u00a0Balanced');
    expect(vsBalanced(6.79)).toBe('78\u00a0%\u00a0larger\u00a0than\u00a0Balanced');
    expect(vsBalanced(3.81)).toBe('');
    expect(DETAIL_STOPS.map((d) => vsBalanced(d.mb).replaceAll('\u00a0', ' '))).toEqual([
      '48 % smaller than Balanced',
      '38 % smaller than Balanced',
      '31 % smaller than Balanced',
      '',
      '18 % larger than Balanced',
      '78 % larger than Balanced',
      '176 % larger than Balanced',
    ]);
    // Measured only with balanced effort, standard progressive and no target, on a stop.
    expect(typicalMb(defaultSettings())).toBe(3.81);
    expect(typicalMb({ ...defaultSettings(), effort: 'fast' })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), progressive: 'search' })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), progressive: 'sequential' })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), targetSsimulacra2: 82 })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), quality: 88 })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), quality: 82, chroma: '444' })).toBeNull();
    expect(typicalMb({ ...defaultSettings(), quality: 82 })).toBe(2.64);
  });

  it('describes custom encoder settings briefly', () => {
    expect(describeEncoder({ ...defaultSettings(), quality: 88, effort: 'fast' })).toBe('Q88 · 4:4:4 · Fast');
    expect(describeSpeed({ ...defaultSettings(), progressive: 'search' })).toBe('Optimized · scan search');
    expect(describeSpeed({ ...defaultSettings(), effort: 'fast', progressive: 'sequential' })).toBe('Fast · baseline');
    expect(describeEncoder({ ...defaultSettings(), targetSsimulacra2: 80, progressive: 'search' })).toBe(
      'target SSIMULACRA2 80 · 4:4:4 · scan search',
    );
  });
});

describe('Your sweet spot', () => {
  const at = (q: number) => DETAIL_STOPS.findIndex((d) => d.quality === q);

  it('is a stop by quality; anything else is none', () => {
    expect(sweetSpotStop(82)).toBe(at(82));
    expect(sweetSpotStop(83)).toBe(-1);
    expect(sweetSpotStop(null)).toBe(-1);
    expect(stopLabel(at(82))).toBe('Q82');
    expect(stopLabel(at(87))).toBe('Balanced');
  });

  it('every level names the stops alike: presets by name, the others by quality', () => {
    // Photographer's labelled ticks, Expert's shortcuts and the sweet spot all use stopLabel.
    expect(DETAIL_STOPS.map((_, i) => stopLabel(i))).toEqual([
      'Q70',
      'Smaller files',
      'Q82',
      'Balanced',
      'Q90',
      'Extra detail',
      'Q98',
    ]);
    // A shortcut gives what the slider and Simple's preset give, at the same speed.
    const d = defaultSettings();
    for (const p of PRESETS) {
      const i = DETAIL_STOPS.findIndex((x) => x.preset === p.id);
      expect(stopLabel(i)).toBe(p.name);
      expect(applyStop(d, i)).toEqual(applyPreset(d, p.id));
      expect(detectStop(applyPreset(d, p.id))).toBe(i);
    }
  });

  it('Simple: a choice of its own unless it equals a preset, which it marks', () => {
    const d = defaultSettings();
    expect(simpleSweetSpot(d, null)).toBeNull();
    expect(simpleSweetSpot(d, 83)).toBeNull();
    expect(simpleSweetSpot(d, 82)).toEqual({ stop: at(82), preset: null, selected: false });
    DETAIL_STOPS.forEach((stop, i) => {
      // On its stop it is selected, unless it is a preset: then the preset itself is.
      expect(simpleSweetSpot(applyStop(d, i), stop.quality)).toEqual({
        stop: i,
        preset: stop.preset ?? null,
        selected: !stop.preset,
      });
    });
  });

  it('settings on the stop at Optimized speed select it instead of Custom, like a preset; others do not', () => {
    const d = defaultSettings();
    const on = applyStop(d, at(82));
    expect(detectPreset(on)).toBe('custom');
    expect(simpleSweetSpot(on, 82)?.selected).toBe(true);
    // Other speeds are Custom, as they are for the presets.
    expect(simpleSweetSpot({ ...on, effort: 'fast' }, 82)?.selected).toBe(false);
    expect(simpleSweetSpot({ ...on, progressive: 'search' }, 82)?.selected).toBe(false);
    // Choosing it in Simple (stop, then Optimized) selects it from any speed.
    const fast = { ...d, effort: 'fast' as const, progressive: 'search' as const };
    expect(simpleSweetSpot(applySpeed(applyStop(fast, at(82)), 'optimized'), 82)?.selected).toBe(true);
    // Chroma resolved as the stop would: Q82 4:2:0 is the stop, Q82 4:4:4 is not.
    expect(simpleSweetSpot({ ...on, chroma: '420' }, 82)?.selected).toBe(true);
    expect(simpleSweetSpot({ ...on, chroma: '444' }, 82)?.selected).toBe(false);
    expect(simpleSweetSpot({ ...on, quality: 83 }, 82)?.selected).toBe(false);
    expect(simpleSweetSpot({ ...on, targetSsimulacra2: 80 }, 82)?.selected).toBe(false);
    expect(simpleSweetSpot(d, 82)?.selected).toBe(false);
  });
});

describe('Photographer choices', () => {
  it('detail stops: seven, Balanced in the middle, presets labelled; 4:4:4 from Balanced up', () => {
    expect(DETAIL_STOPS.map((d) => [d.name, stopMeta(d)])).toEqual([
      ['Minimum', 'Quality 70 · 4:2:0'],
      ['Smaller files', 'Quality 78 · 4:2:0'],
      ['Between Smaller files and Balanced', 'Quality 82 · 4:2:0'],
      ['Balanced', 'Quality 87 · 4:4:4'],
      ['Between Balanced and Extra detail', 'Quality 90 · 4:4:4'],
      ['Extra detail', 'Quality 95 · 4:4:4'],
      ['Maximum', 'Quality 98 · 4:4:4'],
    ]);
    expect(DETAIL_STOPS.map((d) => d.preset ?? null)).toEqual([null, 'smaller', null, 'balanced', null, 'extra', null]);
    expect(detectStop(defaultSettings())).toBe((DETAIL_STOPS.length - 1) / 2);
    for (const id of ['smaller', 'balanced', 'extra'] as const) {
      expect(DETAIL_STOPS[detectStop(applyPreset(defaultSettings(), id))]?.preset).toBe(id);
    }
  });

  it('a stop sets quality and chroma only, and is detected by effective chroma', () => {
    const base = {
      ...defaultSettings(),
      effort: 'fast' as const,
      progressive: 'search' as const,
      targetSsimulacra2: 80,
    };
    DETAIL_STOPS.forEach((_, i) => {
      const s = applyStop(base, i);
      expect(detectStop(s)).toBe(i);
      expect(s).toMatchObject({ effort: 'fast', progressive: 'search', targetSsimulacra2: null });
    });
    expect(detectStop({ ...defaultSettings(), quality: 90, chroma: '444' })).toBe(4);
    expect(detectStop({ ...defaultSettings(), quality: 82, chroma: '420' })).toBe(2);
    expect(detectStop({ ...defaultSettings(), quality: 82, chroma: '444' })).toBe(-1);
    expect(detectStop({ ...defaultSettings(), quality: 90, chroma: '420' })).toBe(-1);
    expect(detectStop({ ...defaultSettings(), quality: 88 })).toBe(-1);
    expect(detectStop({ ...defaultSettings(), targetSsimulacra2: 85 })).toBe(-1);
    // Off the scale: the slider rests on the nearest stop, the settings stay.
    expect(nearestStop({ ...defaultSettings(), quality: 88 })).toBe(3);
    expect(nearestStop({ ...defaultSettings(), quality: 89 })).toBe(4);
    expect(nearestStop({ ...defaultSettings(), quality: 84 })).toBe(2);
    expect(nearestStop({ ...defaultSettings(), quality: 40 })).toBe(0);
  });

  it('speed is Fast or Optimized; scan search or baseline (Expert) are Custom', () => {
    expect(SPEEDS.map((x) => x.id)).toEqual(['fast', 'optimized']);
    expect(detectSpeed(defaultSettings())).toBe('optimized');
    expect(applySpeed(defaultSettings(), 'fast')).toMatchObject({ effort: 'fast', progressive: 'standard' });
    expect(detectSpeed(applySpeed(defaultSettings(), 'fast'))).toBe('fast');
    expect(detectSpeed({ ...defaultSettings(), progressive: 'search' })).toBe('custom');
    expect(detectSpeed({ ...defaultSettings(), effort: 'fast', progressive: 'sequential' })).toBe('custom');
    const q = applySpeed(defaultSettings(), 'fast');
    expect([q.quality, q.chroma]).toEqual([87, 'auto']);
  });

  it('photo information presets map onto the metadata switches', () => {
    expect(metadataPreset('photography')).toEqual(defaultSettings().metadata);
    expect(metadataPreset('photography')).toEqual({
      icc: true,
      exif: true,
      location: false,
      xmp: true,
      editHistory: false,
      iptc: true,
      dpi: true,
      serialNumbers: false,
      copyright: true,
      people: false,
    });
    expect(metadataPreset('personal')).toEqual({
      ...defaultSettings().metadata,
      serialNumbers: true,
      people: true,
    });
    expect(metadataPreset('minimal')).toEqual({
      icc: true,
      exif: false,
      location: false,
      xmp: false,
      editHistory: false,
      iptc: false,
      dpi: false,
      serialNumbers: false,
      copyright: true,
      people: false,
    });
    for (const p of METADATA_PRESETS) {
      const s = applyMetadataPreset({ ...defaultSettings(), quality: 70 }, p.id);
      expect(detectMetadataPreset(s.metadata)).toBe(p.id);
      expect(s.quality).toBe(70);
    }
    // No preset turns GPS on (only its own switch): Personal library keeps it as it is,
    // Photography and Minimal turn it off.
    const gpsOn = { ...defaultSettings(), metadata: { ...defaultSettings().metadata, location: true } };
    expect(applyMetadataPreset(defaultSettings(), 'personal').metadata.location).toBe(false);
    expect(applyMetadataPreset(gpsOn, 'personal').metadata.location).toBe(true);
    expect(applyMetadataPreset(gpsOn, 'photography').metadata.location).toBe(false);
    expect(applyMetadataPreset(gpsOn, 'minimal').metadata.location).toBe(false);
    // Serial numbers and people are the difference between Photography and Personal library.
    expect(detectMetadataPreset({ ...defaultSettings().metadata, serialNumbers: true, people: true })).toBe('personal');
    expect(detectMetadataPreset({ ...defaultSettings().metadata, serialNumbers: true })).toBe('custom');
    expect(detectMetadataPreset({ ...defaultSettings().metadata, people: true })).toBe('custom');
    expect(detectMetadataPreset({ ...metadataPreset('personal'), people: false })).toBe('custom');
    expect(detectMetadataPreset({ ...defaultSettings().metadata, editHistory: true })).toBe('custom');
    // GPS is a switch of its own next to the presets: ignored.
    expect(detectMetadataPreset({ ...defaultSettings().metadata, location: true })).toBe('photography');
    expect(detectMetadataPreset({ ...metadataPreset('personal'), location: false })).toBe('personal');
    expect(metadataPreset('personal').location).toBe(false);
    expect(detectMetadataPreset({ ...defaultSettings().metadata, copyright: false })).toBe('custom');
    expect(detectMetadataPreset({ ...metadataPreset('minimal'), copyright: false })).toBe('custom');
    // The earlier Minimal (ICC and capture data) is no preset any more.
    expect(detectMetadataPreset({ ...metadataPreset('minimal'), exif: true, copyright: false })).toBe('custom');
  });
});
