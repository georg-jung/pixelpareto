/**
 * Photography-oriented encoder presets. A preset covers only the encoder
 * controls below; metadata, color and measurement are never touched.
 */

import type { Chroma, Effort, Progressive, Settings } from './model';

export type PresetId = 'balanced' | 'highFidelity' | 'fineDetail' | 'compact';

export interface PresetValues {
  quality: number;
  chroma: Chroma;
  progressive: Progressive;
  effort: Effort;
  adaptiveQuantization: boolean;
}

export interface Preset {
  id: PresetId;
  name: string;
  /** One line under the tile. */
  summary: string;
  values: PresetValues;
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'balanced',
    name: 'Balanced',
    summary: 'Visually lossless for most photos. Default.',
    values: {
      quality: 90,
      chroma: 'auto',
      progressive: 'standard',
      effort: 'balanced',
      adaptiveQuantization: true,
    },
  },
  {
    id: 'highFidelity',
    name: 'High Fidelity',
    summary: 'For close scrutiny and printing.',
    values: {
      quality: 95,
      chroma: '444',
      progressive: 'standard',
      effort: 'balanced',
      adaptiveQuantization: true,
    },
  },
  {
    id: 'fineDetail',
    name: 'Fine Detail',
    summary: 'Textures and foliage. Slower scan search.',
    values: {
      quality: 92,
      chroma: '444',
      progressive: 'search',
      effort: 'balanced',
      adaptiveQuantization: true,
    },
  },
  {
    id: 'compact',
    name: 'Compact',
    summary: 'Small files for sharing and web.',
    values: {
      quality: 80,
      chroma: '420',
      progressive: 'search',
      effort: 'balanced',
      adaptiveQuantization: true,
    },
  },
];

export const DEFAULT_PRESET: PresetId = 'balanced';

export const PRESET_KEYS: readonly (keyof PresetValues)[] = [
  'quality',
  'chroma',
  'progressive',
  'effort',
  'adaptiveQuantization',
];

/** The preset the settings match exactly, or `'custom'`. */
export function detectPreset(s: Settings): PresetId | 'custom' {
  for (const p of PRESETS) {
    if (PRESET_KEYS.every((k) => s[k] === p.values[k])) return p.id;
  }
  return 'custom';
}

export function applyPreset(s: Settings, id: PresetId): Settings {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return s;
  return { ...s, ...p.values, metadata: { ...s.metadata } };
}
