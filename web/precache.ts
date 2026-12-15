import { createHash } from 'node:crypto';

/** One precached file: URL relative to the scope and SHA-256 of its bytes (hex). */
export type PrecacheEntry = [url: string, sha256: string];

/**
 * The service worker's precache list for a build: every shipped file except
 * source maps and the worker itself, each with its content hash so the worker
 * can reject a mixed deployment. The version covers names, contents and the
 * worker source.
 */
export function buildPrecache(files: Record<string, Uint8Array>, worker: string) {
  const hash = createHash('sha256').update(worker);
  const entries: PrecacheEntry[] = [];
  for (const name of Object.keys(files).sort()) {
    // Source maps are not needed offline; hidden files (.DS_Store) are
    // often not served by static hosts and would fail the install.
    if (name.endsWith('.map') || name === 'sw.js' || name.split('/').some((part) => part.startsWith('.'))) continue;
    const bytes = files[name];
    if (!bytes) throw new Error(`Missing build output: ${name}`);
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    entries.push([`./${name}`, createHash('sha256').update(bytes).digest('hex')]);
  }
  return { version: hash.digest('hex'), entries, urls: entries.map(([url]) => url) };
}
