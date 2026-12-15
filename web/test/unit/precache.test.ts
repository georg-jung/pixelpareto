import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildPrecache } from '../../precache';

const files = {
  'index.html': Buffer.from('<html>'),
  'assets/engine.wasm': Uint8Array.of(0, 255),
  'assets/convert.worker.js': Buffer.from('worker'),
  'third-party-licenses.html': Buffer.from('licenses'),
  'pixelpareto-tiff.lrtemplate': Buffer.from('preset'),
  'assets/convert.worker.js.map': Buffer.from('map'),
  '.DS_Store': Buffer.from('finder'),
  'icons/.DS_Store': Buffer.from('finder'),
};

describe('offline build', () => {
  it('lists relative app and public assets in stable order without maps', () => {
    const build = buildPrecache(files, 'worker');
    expect(build.urls).toEqual([
      './assets/convert.worker.js',
      './assets/engine.wasm',
      './index.html',
      './pixelpareto-tiff.lrtemplate',
      './third-party-licenses.html',
    ]);
    expect(buildPrecache(Object.fromEntries(Object.entries(files).reverse()), 'worker')).toEqual(build);
  });

  it('versions file names, binary contents, public files and the worker itself', () => {
    const { version, urls } = buildPrecache(files, 'worker');
    for (const url of urls) {
      const name = url.slice(2);
      const updated = { ...files, [name]: Uint8Array.of(0, 254) };
      expect(buildPrecache(updated, 'worker').version).not.toBe(version);
    }
    const { 'index.html': html, ...rest } = files;
    expect(buildPrecache({ ...rest, 'renamed.html': html }, 'worker').version).not.toBe(version);
    expect(buildPrecache(files, 'new worker').version).not.toBe(version);
  });

  it('records the SHA-256 of each file for integrity checks', () => {
    const { entries } = buildPrecache(files, 'worker');
    const html = createHash('sha256').update('<html>').digest('hex');
    expect(entries.find(([url]) => url === './index.html')?.[1]).toBe(html);
    for (const [, sha] of entries) expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });
});
