/**
 * Named choices over the one Settings model (docs/ux.md): quality presets,
 * the Photographer level's detail stops (with the typical sizes), speeds and
 * photo-information presets. Each `apply*` changes only the fields it names; each `detect*`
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

export type PresetId = 'smaller' | 'balanced' | 'extra';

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
  values: PresetValues;
}

/**
 * Values from the preset benchmark on 12 real 24 MP exports
 * (docs/benchmarks.md, "Presets"; docs/decisions.md #17). Chroma is `auto`
 * everywhere (Q78 → 4:2:0, Q87/Q95 → 4:4:4). Balanced is the default, so
 * its values come from model.ts. Typical sizes are in DETAIL_STOPS.
 */
export const PRESETS: readonly Preset[] = [
  {
    id: 'smaller',
    name: 'Smaller files',
    summary: 'For sharing and the web.',
    values: { quality: 78, chroma: 'auto', progressive: 'standard', effort: 'balanced' },
  },
  {
    id: 'balanced',
    name: 'Balanced',
    summary: 'Hard to tell from the original. For everyday use.',
    values: { ...DEFAULT_ENCODER },
  },
  {
    id: 'extra',
    name: 'Extra detail',
    summary: 'For very close inspection and fine textures.',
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

// ------------------------------------------------------------ detail stops and typical sizes

/** A stop is a quality with automatic chroma (4:4:4 from Q85, so from Balanced up). */
export interface DetailStop {
  /** The preset's name, "Between … and …", or Minimum/Maximum. */
  name: string;
  /** Set on the three stops that equal a preset (the only labelled ticks). */
  preset?: PresetId;
  quality: number;
  /** Typical JPEG size of a 24 MP photo in MB (balanced effort, standard progressive). */
  mb: number;
}

const atPreset = (id: PresetId, mb: number): DetailStop => {
  const p = presetById(id);
  return { name: p.name, preset: id, quality: p.values.quality, mb };
};
const between = (a: PresetId, b: PresetId) => `Between ${presetById(a).name} and ${presetById(b).name}`;

/**
 * The Photographer slider, smallest first: seven equally spaced stops with
 * Balanced in the middle. Also the one table of typical sizes (by quality
 * and the chroma `auto` resolves to: 4:2:0 up to Q82, 4:4:4 from Q87);
 * Simple, Expert and the help take theirs from here.
 *
 * Sizes: medians on 12 real 24 MP exports, balanced effort, standard
 * progressive (docs/benchmarks.md); shown rounded, percentages from these
 * values.
 */
export const DETAIL_STOPS: readonly DetailStop[] = [
  { name: 'Minimum', quality: 70, mb: 1.98 },
  atPreset('smaller', 2.37),
  { name: between('smaller', 'balanced'), quality: 82, mb: 2.64 },
  atPreset('balanced', 3.81),
  { name: between('balanced', 'extra'), quality: 90, mb: 4.48 },
  atPreset('extra', 6.79),
  { name: 'Maximum', quality: 98, mb: 10.5 },
];

/** "Balanced" for the named stops, "Q82" for the others. */
export function stopLabel(i: number): string {
  const d = DETAIL_STOPS[i];
  if (!d) return '';
  return d.preset ? d.name : `Q${d.quality}`;
}

/** Index of the stop at this quality (the remembered sweet spot), or -1 for none or any other value. */
export function sweetSpotStop(quality: number | null): number {
  return quality === null ? -1 : DETAIL_STOPS.findIndex((d) => d.quality === quality);
}

/**
 * How Simple shows the remembered sweet spot (a stop's quality, or null):
 * as a choice of its own (`preset` null) or as a mark on the preset it
 * equals. Like a preset, its own choice is `selected` only at Optimized
 * speed (balanced effort, standard progressive) on that stop (quality and
 * effective chroma, target off); other settings show as Custom. Null when
 * nothing (valid) is remembered.
 */
export function simpleSweetSpot(
  s: Settings,
  quality: number | null,
): { stop: number; preset: PresetId | null; selected: boolean } | null {
  const stop = sweetSpotStop(quality);
  const d = DETAIL_STOPS[stop];
  if (!d) return null;
  const preset = d.preset ?? null;
  return { stop, preset, selected: preset === null && detectStop(s) === stop && detectSpeed(s) === 'optimized' };
}

/** "Quality 87 · 4:4:4". */
export function stopMeta(d: DetailStop): string {
  return `Quality ${d.quality} · ${chromaLabel(resolveChroma('auto', d.quality))}`;
}

/** Index of the stop with this quality and effective chroma (target mode not considered), or -1. */
function stopIndex(v: PresetValues): number {
  const chroma = resolveChroma(v.chroma, v.quality);
  return DETAIL_STOPS.findIndex((d) => d.quality === v.quality && resolveChroma('auto', d.quality) === chroma);
}

/** Index of the stop the settings are on (effective chroma), or -1 (target mode counts as off the scale). */
export function detectStop(s: Settings): number {
  return s.targetSsimulacra2 === null ? stopIndex(s) : -1;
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

/**
 * Typical size (MB) of a 24 MP photo with these encoder values, or null: only
 * the stops were measured, with balanced effort, standard progressive and no
 * target mode (presets have none).
 */
export function typicalMb(v: PresetValues & { targetSsimulacra2?: number | null }): number | null {
  if (v.effort !== 'balanced' || v.progressive !== 'standard' || (v.targetSsimulacra2 ?? null) !== null) return null;
  return DETAIL_STOPS[stopIndex(v)]?.mb ?? null;
}

/** "≈3.8 MB". */
export function sizeText(mb: number): string {
  return `≈${mb.toFixed(1)} MB`;
}

/** "38 % smaller than Balanced" / "78 % larger than Balanced", or "" when the same. */
export function vsBalanced(mb: number): string {
  const balanced = (DETAIL_STOPS.find((d) => d.preset === 'balanced') as DetailStop).mb;
  const pct = Math.round((mb / balanced - 1) * 100);
  // No-break spaces: the comparison wraps as a whole, never inside.
  return pct === 0 ? '' : `${Math.abs(pct)}\u00a0%\u00a0${pct < 0 ? 'smaller' : 'larger'}\u00a0than\u00a0Balanced`;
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
    summary: 'Camera, lens, capture data, creator, copyright, keywords. No serials, people or edit history.',
  },
  {
    id: 'personal',
    name: 'Personal library',
    summary: 'Photography plus serial numbers and people (names and face areas).',
  },
  { id: 'minimal', name: 'Minimal', summary: 'Color profile, creator and copyright only. No capture data.' },
];

/**
 * Photography is the default metadata; Personal library adds serial numbers
 * and people (names and face areas); Minimal keeps only the ICC profile and
 * creator/copyright (which the core writes even with EXIF, XMP and IPTC off).
 * GPS location is off in all three: only its own switch turns it on.
 */
export function metadataPreset(id: MetadataPresetId): MetadataSettings {
  const m = defaultMetadata();
  if (id === 'personal') return { ...m, serialNumbers: true, people: true };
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
      people: false,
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

/**
 * The preset's switches. GPS is never turned on by a preset, only by its own
 * switch: Personal library keeps it as it is, Photography and Minimal turn it off.
 */
export function applyMetadataPreset(s: Settings, id: MetadataPresetId): Settings {
  return { ...s, metadata: { ...metadataPreset(id), location: id === 'personal' && s.metadata.location } };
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
