/**
 * Named choices over the one Settings model (docs/ux.md): quality presets,
 * the Photographer level's detail stops, speeds and photo-information
 * presets. Each `apply*` changes only the fields it names; each `detect*`
 * compares effective values and returns `'custom'` when nothing matches.
 * Nothing here is stored: the settings are.
 */

import {
  type Chroma,
  chromaLabel,
  DEFAULT_ENCODER,
  defaultMetadata,
  type Effort,
  effectiveChroma,
  LEGACY_ENCODER,
  METADATA_KEYS,
  type MetadataSettings,
  type Progressive,
  resolveChroma,
  type Settings,
} from './model';

// ------------------------------------------------------------ quality presets

export type PresetId = 'smaller' | 'balanced' | 'higher';

export interface PresetValues {
  quality: number;
  chroma: Chroma;
  progressive: Progressive;
  effort: Effort;
}

export interface Preset {
  id: PresetId;
  name: string;
  /** One line: what it is for. */
  summary: string;
  /** Typical JPEG size of a 24 MP photo (static text). */
  typicalSize: string;
  values: PresetValues;
}

/**
 * Values and typical sizes from the preset benchmark on 12 real 24 MP
 * exports (docs/benchmarks.md, "Presets"; docs/decisions.md #17). Chroma is
 * `auto` everywhere (Q78 → 4:2:0, Q87/Q95 → 4:4:4). Balanced is the
 * default, so its values come from model.ts.
 */
export const PRESETS: readonly Preset[] = [
  {
    id: 'smaller',
    name: 'Smaller files',
    summary: 'For sharing and the web.',
    typicalSize: '≈2.4 MB',
    values: { quality: 78, chroma: 'auto', progressive: 'standard', effort: 'balanced' },
  },
  {
    id: 'balanced',
    name: 'Balanced',
    summary: 'Hard to tell from the original. For everyday use.',
    typicalSize: '≈3.8 MB',
    values: { ...DEFAULT_ENCODER },
  },
  {
    id: 'higher',
    name: 'Higher quality',
    summary: 'For printing and close inspection.',
    typicalSize: '≈6.8 MB',
    values: { quality: 95, chroma: 'auto', progressive: 'standard', effort: 'balanced' },
  },
];

export function presetById(id: PresetId): Preset {
  return PRESETS.find((p) => p.id === id) as Preset;
}

/** The preset the settings match by effective values (target mode off), or `'custom'`. */
export function detectPreset(s: Settings): PresetId | 'custom' {
  if (s.targetSsimulacra2 !== null) return 'custom';
  const chroma = resolveChroma(s.chroma, s.quality);
  for (const p of PRESETS) {
    const v = p.values;
    if (
      s.quality === v.quality &&
      chroma === resolveChroma(v.chroma, v.quality) &&
      s.progressive === v.progressive &&
      s.effort === v.effort
    ) {
      return p.id;
    }
  }
  return 'custom';
}

/** "Q87 · 4:4:4": quality and the chroma it resolves to. */
export function presetMeta(v: PresetValues): string {
  return `Q${v.quality} · ${chromaLabel(resolveChroma(v.chroma, v.quality))}`;
}

/** The preset's name, or "Custom". */
export function presetName(s: Settings): string {
  const id = detectPreset(s);
  return id === 'custom' ? 'Custom' : presetById(id).name;
}

/** Encoder values of the preset; metadata, color and measurement stay. Target mode turns off. */
export function applyPreset(s: Settings, id: PresetId): Settings {
  return { ...s, ...presetById(id).values, targetSsimulacra2: null };
}

/**
 * The encoder defaults before the presets (quality 90, automatic chroma,
 * standard progressive, balanced effort). Users who kept them start in
 * Simple after the update, with these settings shown as Custom.
 */
export function isLegacyDefault(s: Settings): boolean {
  const l = LEGACY_ENCODER;
  return (
    s.quality === l.quality &&
    s.chroma === l.chroma &&
    s.progressive === l.progressive &&
    s.effort === l.effort &&
    s.adaptiveQuantization &&
    s.targetSsimulacra2 === null
  );
}

// ------------------------------------------------------------ detail stops (Photographer)

/** A stop is a quality with automatic chroma (4:4:4 from Q85, so from Balanced up). */
export interface DetailStop {
  label: string;
  quality: number;
}

/** The detail slider, smallest first. The stops equal to the three presets carry their names. */
export const DETAIL_STOPS: readonly DetailStop[] = [
  { label: 'Smallest', quality: 70 },
  { label: presetById('smaller').name, quality: presetById('smaller').values.quality },
  { label: 'Balanced', quality: presetById('balanced').values.quality },
  { label: 'High', quality: 90 },
  { label: presetById('higher').name, quality: presetById('higher').values.quality },
  { label: 'Maximum', quality: 98 },
];

/** "Quality 87 · 4:4:4". */
export function stopMeta(d: DetailStop): string {
  return `Quality ${d.quality} · ${chromaLabel(resolveChroma('auto', d.quality))}`;
}

/** Index of the stop the settings are on (effective chroma), or -1 (target mode counts as off the scale). */
export function detectStop(s: Settings): number {
  if (s.targetSsimulacra2 !== null) return -1;
  const chroma = resolveChroma(s.chroma, s.quality);
  return DETAIL_STOPS.findIndex((d) => d.quality === s.quality && resolveChroma('auto', d.quality) === chroma);
}

/** The stop closest in quality, where the slider rests while the settings are custom. */
export function nearestStop(s: Settings): number {
  let best = 0;
  DETAIL_STOPS.forEach((d, i) => {
    if (Math.abs(d.quality - s.quality) < Math.abs((DETAIL_STOPS[best] as DetailStop).quality - s.quality)) best = i;
  });
  return best;
}

export function applyStop(s: Settings, index: number): Settings {
  const d = DETAIL_STOPS[index];
  if (!d) return s;
  return { ...s, quality: d.quality, chroma: 'auto', targetSsimulacra2: null };
}

// ------------------------------------------------------------ speed (Photographer)

export type SpeedId = 'fast' | 'optimized';

/**
 * Effort only. Progressive scan search saved < 0.6 % for ~2.5× the encode
 * time, so it is an Expert setting; with it (or baseline) the speed is Custom.
 */
export const SPEEDS: readonly { id: SpeedId; label: string; effort: Effort }[] = [
  { id: 'fast', label: 'Fast', effort: 'fast' },
  { id: 'optimized', label: 'Optimized', effort: 'balanced' },
];

export function detectSpeed(s: Settings): SpeedId | 'custom' {
  if (s.progressive !== 'standard') return 'custom';
  return SPEEDS.find((x) => x.effort === s.effort)?.id ?? 'custom';
}

/** Sets the effort; a Custom progressive mode (Expert) becomes standard again. */
export function applySpeed(s: Settings, id: SpeedId): Settings {
  const x = SPEEDS.find((v) => v.id === id);
  return x ? { ...s, effort: x.effort, progressive: 'standard' } : s;
}

// ------------------------------------------------------------ photo information

export type MetadataPresetId = 'photography' | 'personal' | 'minimal';

export const METADATA_PRESETS: readonly { id: MetadataPresetId; name: string; summary: string }[] = [
  {
    id: 'photography',
    name: 'Photography',
    summary: 'Capture data, camera, lens, creator and copyright, keywords. No serial numbers or edit history.',
  },
  { id: 'personal', name: 'Personal library', summary: 'Photography plus serial numbers; turns GPS location on.' },
  { id: 'minimal', name: 'Minimal', summary: 'Color profile, creator and copyright only. No capture data.' },
];

/**
 * Photography is the default metadata; Personal library adds location and
 * serial numbers; Minimal keeps only the ICC profile and creator/copyright
 * (which the core writes even with EXIF, XMP and IPTC off).
 */
export function metadataPreset(id: MetadataPresetId): MetadataSettings {
  const m = defaultMetadata();
  if (id === 'personal') return { ...m, location: true, serialNumbers: true };
  if (id === 'minimal') {
    return {
      icc: true,
      exif: false,
      location: false,
      xmp: false,
      editHistory: false,
      iptc: false,
      dpi: false,
      serialNumbers: false,
      copyright: true,
    };
  }
  return m;
}

/**
 * The preset the switches match, or `'custom'`. GPS location is its own
 * switch next to the presets (Simple and Photographer), so it is ignored.
 */
export function detectMetadataPreset(m: MetadataSettings): MetadataPresetId | 'custom' {
  for (const p of METADATA_PRESETS) {
    const v = metadataPreset(p.id);
    if (METADATA_KEYS.every((k) => k === 'location' || m[k] === v[k])) return p.id;
  }
  return 'custom';
}

export function applyMetadataPreset(s: Settings, id: MetadataPresetId): Settings {
  return { ...s, metadata: metadataPreset(id) };
}

// ------------------------------------------------------------ descriptions

/** Short description of the encoder choices, for "Custom (…)": e.g. "Q88 · 4:4:4 · Fast". */
export function describeEncoder(s: Settings): string {
  return [
    s.targetSsimulacra2 === null ? `Q${s.quality}` : `target SSIMULACRA2 ${s.targetSsimulacra2}`,
    chromaLabel(effectiveChroma(s)),
    ...speedParts(s),
  ].join(' · ');
}

/** The non-default speed choices in describeEncoder's words: "Fast", "scan search", "baseline". */
function speedParts(s: Settings): string[] {
  const parts: string[] = [];
  if (s.effort === 'fast') parts.push('Fast');
  if (s.progressive === 'search') parts.push('scan search');
  if (s.progressive === 'sequential') parts.push('baseline');
  return parts;
}

/** A Custom speed (Photographer): e.g. "Fast · scan search" or "Optimized · baseline". */
export function describeSpeed(s: Settings): string {
  return [s.effort === 'fast' ? 'Fast' : 'Optimized', ...speedParts(s).filter((p) => p !== 'Fast')].join(' · ');
}
