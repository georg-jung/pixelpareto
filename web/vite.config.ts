import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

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

export default defineConfig(({ mode }) => ({
  // Relative asset URLs: the app works under any subpath (GitHub Pages,
  // Cloudflare static assets, a local folder served by any web server).
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __GIT_COMMIT__: JSON.stringify(build.commit),
    __GIT_MODIFIED__: JSON.stringify(build.modified),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
    __TEST_HOOKS__: JSON.stringify(mode === 'test' || mode === 'development'),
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
