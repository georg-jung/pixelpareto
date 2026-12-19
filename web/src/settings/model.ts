/**
 * Settings model mirroring crates/pixelpareto-core/src/settings.rs (the JSON
 * contract with the WASM worker: camelCase, unknown fields rejected), plus
 * UI preferences that never reach the encoder.
 */

import type { ExistingPolicy } from '../batch/naming';

export type Chroma = 'auto' | '444' | '422' | '420';
export type Progressive = 'search' | 'standard' | 'sequential';
export type Effort = 'fast' | 'balanced';
export type ColorHandling = 'preserve' | 'convertToSrgb';
export type Measure = 'off' | 'full';

export interface MetadataSettings {
  icc: boolean;
  exif: boolean;
  location: boolean;
  xmp: boolean;
  editHistory: boolean;
  iptc: boolean;
  dpi: boolean;
  serialNumbers: boolean;
  /** Creator and copyright in every container, whatever exif/xmp/iptc say (docs/metadata.md). */
  copyright: boolean;
  /** Names of people shown and face areas in XMP (docs/metadata.md). Off by default; Personal library keeps them. */
  people: boolean;
}

export interface Settings {
  quality: number;
  chroma: Chroma;
  progressive: Progressive;
  effort: Effort;
  adaptiveQuantization: boolean;
  color: ColorHandling;
  metadata: MetadataSettings;
  measure: Measure;
  /**
   * Closed-loop mode: search the smallest JPEG reaching this SSIMULACRA2
   * score (`quality` is the starting point). `null` = off.
   */
  targetSsimulacra2: number | null;
}

/** `'auto'` sizes the pool from the hardware; a number is a fixed size. */
export type WorkerCount = 'auto' | number;

/** Which controls and result details are shown (docs/ux.md). Never changes settings. */
export type Level = 'simple' | 'photographer' | 'expert';

/** The photo editor whose export guide the landing page and the header show (docs/ux.md). */
export type Editor = 'lightroomClassic' | 'lightroom' | 'captureOne' | 'darktable' | 'other';

export interface Prefs {
  workers: WorkerCount;
  existingPolicy: ExistingPolicy;
  recursive: boolean;
  level: Level;
  /**
   * Quality of the detail stop "Find your sweet spot" last chose (offered as
   * "Your sweet spot" in Simple), or null. Only this number is stored.
   */
  sweetSpot: number | null;
  /**
   * How many photos (1–5) that sweet spot is based on; null without one.
   * Only this number is stored, nothing about the photos.
   */
  sweetSpotPhotos: number | null;
  /**
   * "No thanks" on the invitation to find the sweet spot (shown when a folder
   * is opened): it is not shown again. Only this boolean is stored.
   */
  inviteDismissed: boolean;
  /** Only this short choice is stored, never anything about the user's files. */
  editor: Editor;
  /** "No thanks" on the desktop app preview after a batch: it is not shown again. Only this boolean is stored. */
  desktopNoteDismissed: boolean;
}

export const CHROMA_VALUES: readonly Chroma[] = ['auto', '444', '422', '420'];
export const PROGRESSIVE_VALUES: readonly Progressive[] = ['search', 'standard', 'sequential'];
export const EFFORT_VALUES: readonly Effort[] = ['fast', 'balanced'];
export const COLOR_VALUES: readonly ColorHandling[] = ['preserve', 'convertToSrgb'];
export const MEASURE_VALUES: readonly Measure[] = ['off', 'full'];
export const POLICY_VALUES: readonly ExistingPolicy[] = ['skip', 'keepBoth', 'replace'];
export const LEVEL_VALUES: readonly Level[] = ['simple', 'photographer', 'expert'];
export const EDITOR_VALUES: readonly Editor[] = ['lightroomClassic', 'lightroom', 'captureOne', 'darktable', 'other'];

export const MIN_WORKERS = 1;
export const MAX_WORKERS = 16;
export const MIN_QUALITY = 1;
export const MAX_QUALITY = 100;
/** "Find your sweet spot" calibrates over at most this many photos. */
export const MAX_SWEET_SPOT_PHOTOS = 5;
/** Same constant as `AUTO_CHROMA_444_FROM_QUALITY` in settings.rs. */
export const AUTO_CHROMA_444_FROM_QUALITY = 85;
/** Range accepted by settings.rs for `targetSsimulacra2`. */
export const MIN_TARGET = 30;
export const MAX_TARGET = 99;
/** Suggested target when the user turns target mode on. */
export const DEFAULT_TARGET = 85;
/** In target mode, `auto` chroma resolves by the target (target.rs `resolve_chroma`). */
export const AUTO_CHROMA_444_FROM_TARGET = 75;

export const METADATA_KEYS: readonly (keyof MetadataSettings)[] = [
  'icc',
  'exif',
  'location',
  'xmp',
  'editHistory',
  'iptc',
  'dpi',
  'serialNumbers',
  'copyright',
  'people',
];

export function defaultMetadata(): MetadataSettings {
  return {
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
  };
}

/**
 * The encoder part of the defaults: the Balanced preset (presets.ts uses
 * these values). Same as `Settings::default()` in settings.rs; the shared
 * vector is testdata/default-settings.json (docs/decisions.md #17).
 */
export const DEFAULT_ENCODER = { quality: 87, chroma: 'auto', progressive: 'standard', effort: 'balanced' } as const;

/** The encoder defaults before the presets, for version-1 documents (store.ts). */
export const LEGACY_ENCODER = { quality: 90, chroma: 'auto', progressive: 'standard', effort: 'balanced' } as const;

export function defaultSettings(): Settings {
  return {
    ...DEFAULT_ENCODER,
    adaptiveQuantization: true,
    color: 'preserve',
    metadata: defaultMetadata(),
    measure: 'off',
    targetSsimulacra2: null,
  };
}

export function defaultPrefs(): Prefs {
  return {
    workers: 'auto',
    existingPolicy: 'skip',
    recursive: false,
    level: 'simple',
    sweetSpot: null,
    sweetSpotPhotos: null,
    inviteDismissed: false,
    editor: 'lightroomClassic',
    desktopNoteDismissed: false,
  };
}

/** The chroma subsampling `auto` resolves to (mirrors `Chroma::resolve`). */
export function resolveChroma(chroma: Chroma, quality: number): Exclude<Chroma, 'auto'> {
  if (chroma !== 'auto') return chroma;
  return quality >= AUTO_CHROMA_444_FROM_QUALITY ? '444' : '420';
}

/** The chroma the encoder will use for these settings, target mode included. */
export function effectiveChroma(s: Settings): Exclude<Chroma, 'auto'> {
  if (s.chroma !== 'auto') return s.chroma;
  if (s.targetSsimulacra2 !== null) return s.targetSsimulacra2 >= AUTO_CHROMA_444_FROM_TARGET ? '444' : '420';
  return resolveChroma('auto', s.quality);
}

export function clampTarget(t: number): number {
  return Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.round(t * 10) / 10));
}

export function chromaLabel(c: Chroma): string {
  return c === 'auto' ? 'Auto' : `${c[0]}:${c[1]}:${c[2]}`;
}

function oneOf<T extends string>(values: readonly T[], v: unknown, fallback: T): T {
  return typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function clampQuality(q: number): number {
  return Math.min(MAX_QUALITY, Math.max(MIN_QUALITY, Math.round(q)));
}

/**
 * Validate untrusted settings (from localStorage) field by field: anything
 * missing or invalid takes its value from `d` (the defaults unless given),
 * unknown fields are dropped. The result always passes the Rust validation.
 */
export function sanitizeSettings(raw: unknown, d: Settings = defaultSettings()): Settings {
  if (!isRecord(raw)) return d;
  const q = raw.quality;
  const meta = isRecord(raw.metadata) ? raw.metadata : {};
  const metadata = { ...d.metadata };
  for (const k of METADATA_KEYS) metadata[k] = bool(meta[k], metadata[k]);
  return {
    quality:
      typeof q === 'number' && Number.isFinite(q) && q >= MIN_QUALITY && q <= MAX_QUALITY ? clampQuality(q) : d.quality,
    chroma: oneOf(CHROMA_VALUES, raw.chroma, d.chroma),
    progressive: oneOf(PROGRESSIVE_VALUES, raw.progressive, d.progressive),
    effort: oneOf(EFFORT_VALUES, raw.effort, d.effort),
    // No UI control (it changes output by <0.1 % at balanced effort; trellis
    // supersedes it): always on in the web app.
    adaptiveQuantization: true,
    color: oneOf(COLOR_VALUES, raw.color, d.color),
    metadata,
    measure: oneOf(MEASURE_VALUES, raw.measure, d.measure),
    targetSsimulacra2:
      typeof raw.targetSsimulacra2 === 'number' &&
      Number.isFinite(raw.targetSsimulacra2) &&
      raw.targetSsimulacra2 >= MIN_TARGET &&
      raw.targetSsimulacra2 <= MAX_TARGET
        ? clampTarget(raw.targetSsimulacra2)
        : d.targetSsimulacra2,
  };
}

export function sanitizePrefs(raw: unknown): Prefs {
  const d = defaultPrefs();
  if (!isRecord(raw)) return d;
  const w = raw.workers;
  return {
    workers:
      w === 'auto'
        ? 'auto'
        : typeof w === 'number' && Number.isInteger(w) && w >= MIN_WORKERS && w <= MAX_WORKERS
          ? w
          : d.workers,
    existingPolicy: oneOf(POLICY_VALUES, raw.existingPolicy, d.existingPolicy),
    recursive: bool(raw.recursive, d.recursive),
    level: oneOf(LEVEL_VALUES, raw.level, d.level),
    // A quality here; store.ts keeps it only if it is a detail stop.
    sweetSpot:
      typeof raw.sweetSpot === 'number' &&
      Number.isInteger(raw.sweetSpot) &&
      raw.sweetSpot >= MIN_QUALITY &&
      raw.sweetSpot <= MAX_QUALITY
        ? raw.sweetSpot
        : d.sweetSpot,
    // store.ts ties it to the sweet spot.
    sweetSpotPhotos:
      typeof raw.sweetSpotPhotos === 'number' &&
      Number.isInteger(raw.sweetSpotPhotos) &&
      raw.sweetSpotPhotos >= 1 &&
      raw.sweetSpotPhotos <= MAX_SWEET_SPOT_PHOTOS
        ? raw.sweetSpotPhotos
        : d.sweetSpotPhotos,
    inviteDismissed: bool(raw.inviteDismissed, d.inviteDismissed),
    editor: oneOf(EDITOR_VALUES, raw.editor, d.editor),
    desktopNoteDismissed: bool(raw.desktopNoteDismissed, d.desktopNoteDismissed),
  };
}

/** Exactly the fields settings.rs accepts, in a fresh object. */
export function toWireSettings(s: Settings): Settings {
  return {
    quality: s.quality,
    chroma: s.chroma,
    progressive: s.progressive,
    effort: s.effort,
    adaptiveQuantization: s.adaptiveQuantization,
    color: s.color,
    metadata: { ...s.metadata },
    measure: s.measure,
    targetSsimulacra2: s.targetSsimulacra2,
  };
}

export function settingsEqual(a: Settings, b: Settings): boolean {
  return JSON.stringify(toWireSettings(a)) === JSON.stringify(toWireSettings(b));
}
