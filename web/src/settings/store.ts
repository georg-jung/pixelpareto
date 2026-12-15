/**
 * Persistence of settings and preferences in localStorage.
 *
 * Only encoder settings and UI preferences are stored. Never file names,
 * folder names, thumbnails or image data. A restored Replace is
 * confirmed in the UI before it overwrites anything (see app.ts).
 */

import {
  defaultPrefs,
  defaultSettings,
  type Prefs,
  type Settings,
  sanitizePrefs,
  sanitizeSettings,
  toWireSettings,
} from './model';

export const STORAGE_KEY = 'pixelpareto:settings:v1';
export const STORAGE_VERSION = 1;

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
 * Parse a stored document. Invalid JSON, another version or a malformed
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

/** Bring any stored shape to the current version. */
export function migrate(raw: unknown): Stored {
  if (typeof raw !== 'object' || raw === null) {
    return { settings: defaultSettings(), prefs: defaultPrefs() };
  }
  const r = raw as Record<string, unknown>;
  if (r.version === STORAGE_VERSION) {
    return { settings: sanitizeSettings(r.settings), prefs: sanitizePrefs(r.prefs) };
  }
  // Unknown (e.g. newer) versions: do not guess, start from defaults.
  return { settings: defaultSettings(), prefs: defaultPrefs() };
}

export function serialize(s: Stored): string {
  const { workers, existingPolicy, recursive } = s.prefs;
  return JSON.stringify({
    version: STORAGE_VERSION,
    settings: toWireSettings(s.settings),
    prefs: { workers, existingPolicy, recursive },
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
