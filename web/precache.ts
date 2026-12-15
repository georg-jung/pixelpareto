import { createHash } from 'node:crypto';

/** Include the worker source in the version without caching the registration script itself. */
export function buildPrecache(files: Record<string, Uint8Array>, worker: string) {
  const hash = createHash('sha256').update(worker);
  const urls: string[] = [];
  for (const name of Object.keys(files).sort()) {
    if (name.endsWith('.map') || name === 'sw.js') continue;
    const bytes = files[name];
    if (!bytes) throw new Error(`Missing build output: ${name}`);
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    urls.push(`./${name}`);
  }
  return { version: hash.digest('hex'), urls };
}
