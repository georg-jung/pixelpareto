/**
 * Persistence of settings and preferences in localStorage.
 *
 * Only encoder settings and UI preferences (including the chosen photo
 * editor, one short value) are stored. Never file names,
 * folder names, thumbnails or image data. A restored Replace is
 * confirmed in the UI before it overwrites anything (see app.ts).
 */

import {
  defaultMetadata,
  defaultPrefs,
  defaultSettings,
  LEGACY_ENCODER,
  type Level,
  METADATA_KEYS,
  type MetadataSettings,
  type Prefs,
  type Settings,
  sanitizePrefs,
  sanitizeSettings,
  toWireSettings,
} from './model';
import { detectMetadataPreset, detectPreset, isLegacyDefault, sweetSpotStop } from './presets';

/** The key keeps its name across document versions; `version` inside says which. */
export const STORAGE_KEY = 'pixelpareto:settings:v1';
export const STORAGE_VERSION = 2;

export interface Stored {
  settings: Settings;
  prefs: Prefs;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Parse a stored document. Invalid JSON, an unknown older version or a malformed
 * shape yield defaults; individual invalid fields fall back one by one.
 */
export function parseStored(text: string | null): Stored {
  if (text === null) return { settings: defaultSettings(), prefs: defaultPrefs() };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { settings: defaultSettings(), prefs: defaultPrefs() };
  }
  return migrate(raw);
}

/**
 * The level a version-1 document opens in (it had none): Simple when its
 * encoder settings are a new preset (by effective values) or the old
 * defaults, with default metadata, measurement off and no target;
 * otherwise Expert, where every choice is visible. The settings themselves
 * are kept exactly (old defaults show as Custom in Simple).
 */
export function levelForV1(s: Settings): Level {
  const d = defaultMetadata();
  const plain =
    (detectPreset(s) !== 'custom' || isLegacyDefault(s)) &&
    s.color === 'preserve' &&
    METADATA_KEYS.every((k) => s.metadata[k] === d[k]) &&
    s.measure === 'off' &&
    s.targetSsimulacra2 === null;
  return plain ? 'simple' : 'expert';
}

/**
 * Version 1 had no `copyright` switch: creator and copyright went wherever
 * EXIF, XMP or IPTC went. Keeping them when any of the three is on keeps
 * (approximately) what such a user wrote before; with all three off, there
 * was none.
 */
function copyrightForV1(m: MetadataSettings): boolean {
  return m.exif || m.xmp || m.iptc;
}

/**
 * `people` came later within version 2 (version 1 had none either): names
 * and face areas went wherever XMP went. A document without it keeps them
 * when it is otherwise Personal library, so that choice stays as it was;
 * every other one takes the new default (removed).
 */
function withPeople(settings: Settings, raw: unknown): Settings {
  const meta = (raw as { metadata?: unknown } | null)?.metadata;
  if (typeof meta === 'object' && meta !== null && 'people' in meta) return settings;
  const people = detectMetadataPreset({ ...settings.metadata, people: true }) === 'personal';
  return { ...settings, metadata: { ...settings.metadata, people } };
}

/** Bring any stored shape to the current version. */
export function migrate(raw: unknown): Stored {
  if (typeof raw !== 'object' || raw === null) {
    return { settings: defaultSettings(), prefs: defaultPrefs() };
  }
  const r = raw as Record<string, unknown>;
  if (r.version === 1) {
    // Missing fields meant the defaults of that time.
    const legacy = sanitizeSettings(r.settings, { ...defaultSettings(), ...LEGACY_ENCODER });
    legacy.metadata.copyright = copyrightForV1(legacy.metadata);
    const settings = withPeople(legacy, r.settings);
    const prefs = { ...sanitizePrefs(r.prefs), level: levelForV1(settings), sweetSpot: null, sweetSpotPhotos: null };
    return { settings, prefs };
  }
  // The current version, or a newer one (best effort: every field is validated on its own).
  // `sweetSpot` came later within version 2: absent means none. `sweetSpotPhotos`
  // came later still: a sweet spot without it was found on one photo.
  if (typeof r.version === 'number' && r.version >= STORAGE_VERSION) {
    const prefs = sanitizePrefs(r.prefs);
    if (sweetSpotStop(prefs.sweetSpot) < 0) prefs.sweetSpot = null;
    prefs.sweetSpotPhotos = prefs.sweetSpot === null ? null : (prefs.sweetSpotPhotos ?? 1);
    return { settings: withPeople(sanitizeSettings(r.settings), r.settings), prefs };
  }
  return { settings: defaultSettings(), prefs: defaultPrefs() };
}

export function serialize(s: Stored): string {
  const {
    workers,
    existingPolicy,
    recursive,
    level,
    sweetSpot,
    sweetSpotPhotos,
    inviteDismissed,
    editor,
    desktopNoteDismissed,
  } = s.prefs;
  return JSON.stringify({
    version: STORAGE_VERSION,
    settings: toWireSettings(s.settings),
    prefs: {
      workers,
      existingPolicy,
      recursive,
      level,
      sweetSpot,
      sweetSpotPhotos,
      inviteDismissed,
      editor,
      desktopNoteDismissed,
    },
  });
}

function defaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Storage can throw when disabled (e.g. blocked third-party storage).
    return null;
  }
}

export function load(storage: StorageLike | null = defaultStorage()): Stored {
  if (!storage) return { settings: defaultSettings(), prefs: defaultPrefs() };
  try {
    return parseStored(storage.getItem(STORAGE_KEY));
  } catch {
    return { settings: defaultSettings(), prefs: defaultPrefs() };
  }
}

export function save(s: Stored, storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, serialize(s));
  } catch {
    // Quota or disabled storage: settings simply are not remembered.
  }
}

export function clear(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
