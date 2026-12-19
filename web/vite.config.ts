import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { buildPrecache } from './precache.ts';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

function git(args: string): string {
  return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim();
}

/**
 * The commit the build can honestly link as its source: in CI the pushed
 * GITHUB_SHA; locally HEAD, but only if the tree is clean and HEAD is on a
 * remote branch. Otherwise '' and the footer says "local build (modified)".
 */
function gitInfo(): { commit: string; modified: boolean } {
  if (process.env.GITHUB_SHA) return { commit: process.env.GITHUB_SHA, modified: false };
  try {
    const commit = git('rev-parse HEAD');
    const dirty = git('status --porcelain --untracked-files=no') !== '';
    const pushed = git(`branch -r --contains ${commit}`) !== '';
    return dirty || !pushed ? { commit: '', modified: true } : { commit, modified: false };
  } catch {
    return { commit: '', modified: true };
  }
}

const build = gitInfo();

/**
 * The product site's origin, only for links the user clicks. Empty (the
 * default): no site links at all. Set PP_SITE_URL to the site's origin when
 * building for a deployment that has the site (see docs/deployment.md).
 */
const siteOrigin = (process.env.PP_SITE_URL ?? '').replace(/\/+$/, '');
if (siteOrigin && !isOrigin(siteOrigin)) {
  throw new Error(`PP_SITE_URL must be an absolute http(s) origin, e.g. https://example.com (got "${siteOrigin}")`);
}

/** Exactly an http(s) origin: no path, query, fragment or credentials (links append paths to it). */
function isOrigin(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === v;
  } catch {
    return false;
  }
}

const serviceWorker: Plugin = {
  name: 'pixelpareto-service-worker',
  apply: 'build',
  // Read the finished output so public/ files and worker chunks count too.
  writeBundle({ dir }) {
    if (!dir) throw new Error('Expected a Vite output directory');
    const files: Record<string, Uint8Array> = {};
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      files[relative(dir, path).split(sep).join('/')] = readFileSync(path);
    }
    const worker = readFileSync(new URL('./sw.js', import.meta.url), 'utf8');
    const { version, entries } = buildPrecache(files, worker);
    const header = `const VERSION = "${version}";\nconst PRECACHE = ${JSON.stringify(entries)};\n`;
    writeFileSync(join(dir, 'sw.js'), header + worker);
  },
};

export default defineConfig(({ mode }) => ({
  // Relative asset URLs: the app works under any subpath (GitHub Pages,
  // Cloudflare static assets, a local folder served by any web server).
  base: './',
  plugins: [serviceWorker],
  define: {
    __HAS_LICENSES__: existsSync(new URL('./public/third-party-licenses.html', import.meta.url)),
    __APP_VERSION__: JSON.stringify(pkg.version),
    __GIT_COMMIT__: JSON.stringify(build.commit),
    __GIT_MODIFIED__: JSON.stringify(build.modified),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
    __TEST_HOOKS__: JSON.stringify(mode === 'test' || mode === 'development'),
    __SITE_URL__: JSON.stringify(siteOrigin),
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    assetsInlineLimit: 0,
  },
  worker: {
    format: 'es',
  },
  server: {
    // The naming tests import ../testdata; the dev server may serve it.
    fs: { allow: ['..'] },
  },
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
  },
}));
