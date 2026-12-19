/**
 * Browser test helpers. Folders live in the origin private file system
 * (OPFS): `navigator.storage.getDirectory()` yields real
 * FileSystemDirectoryHandles, which the test-only hook hands to the app in
 * place of the native folder picker. Every test gets a fresh browser
 * context, hence an empty OPFS.
 */

import { expect, type Page } from '@playwright/test';
import { makeTiff, type TiffOptions } from '../support/tiff';

/** The product site origin the test build links to (playwright.config.ts sets PP_SITE_URL). */
export const TEST_SITE = 'https://site.pixelpareto.test';

export type FileSpec =
  { path: string; tiff: TiffOptions } | { path: string; text: string } | { path: string; base64: string };

/** Fail the test if the app talks to any origin but its own. */
export function guardNetwork(page: Page, baseURL: string): string[] {
  const origin = new URL(baseURL).origin;
  const foreign: string[] = [];
  page.on('request', (r) => {
    const u = r.url();
    if (u.startsWith('data:') || u.startsWith('blob:')) return;
    if (new URL(u).origin !== origin) foreign.push(u);
  });
  return foreign;
}

/**
 * Make the page see no relaxed SIMD (as in Safari), so it loads the plain
 * SIMD128 build: rejects the probe of src/capabilities.ts, the only small
 * module holding f32x4.relaxed_madd (0xfd 0x85 0x02). Call before gotoApp.
 */
export async function withoutRelaxedSimd(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const validate = WebAssembly.validate;
    WebAssembly.validate = (bytes: BufferSource) => {
      const b = ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
      return b.length < 64 && b.some((v, i) => v === 0xfd && b[i + 1] === 0x85 && b[i + 2] === 2)
        ? false
        : validate(bytes);
    };
  });
}

export async function gotoApp(page: Page): Promise<void> {
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
}

/** Create files (synthetic TIFFs generated in the page) in OPFS folder `folder`. */
export async function writeFolder(page: Page, folder: string, files: FileSpec[]): Promise<void> {
  await page.evaluate(`window.__makeTiff = ${makeTiff.toString()}`);
  await page.evaluate(
    async ({ folder, files }) => {
      const make = (window as unknown as { __makeTiff: (o: unknown) => Uint8Array<ArrayBuffer> }).__makeTiff;
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(folder, { create: true });
      for (const f of files) {
        const parts = f.path.split('/');
        const name = parts.pop() as string;
        let dir = base;
        for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        if ('tiff' in f) await w.write(make(f.tiff));
        else if ('text' in f) await w.write(f.text);
        else await w.write(Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)));
        await w.close();
      }
    },
    { folder, files },
  );
}

/** Open an OPFS folder in the app through the test hook. */
export async function openFolder(page: Page, folder: string, options?: { useMove?: boolean }): Promise<void> {
  await page.evaluate(
    async ({ folder, options }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(folder);
      const hook = (
        window as unknown as { __pixelparetoTest: { openDirectory: (d: unknown, o?: unknown) => Promise<void> } }
      ).__pixelparetoTest;
      await hook.openDirectory(dir, options);
    },
    { folder, options },
  );
}

export interface Entry {
  path: string;
  size: number;
}

/** All files below an OPFS folder (recursively), sorted by path. */
export async function listFolder(page: Page, folder: string): Promise<Entry[]> {
  return page.evaluate(async (folder) => {
    const root = await navigator.storage.getDirectory();
    const out: { path: string; size: number }[] = [];
    type Dir = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
    const walk = async (d: Dir, prefix: string) => {
      for await (const e of d.values()) {
        if (e.kind === 'file') {
          const f = await (e as FileSystemFileHandle).getFile();
          out.push({ path: prefix + e.name, size: f.size });
        } else {
          await walk(e as Dir, `${prefix}${e.name}/`);
        }
      }
    };
    await walk((await root.getDirectoryHandle(folder)) as Dir, '');
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }, folder);
}

/** SHA-256 (hex) of a file, to prove sources are untouched. */
export async function hashFile(page: Page, folder: string, path: string): Promise<string> {
  return page.evaluate(
    async ({ folder, path }) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const parts = path.split('/');
      const name = parts.pop() as string;
      for (const p of parts) dir = await dir.getDirectoryHandle(p);
      const buf = await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer();
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
    },
    { folder, path },
  );
}

/** Check a JPEG: SOI/EOI markers and that the browser decodes it. */
export async function inspectJpeg(
  page: Page,
  folder: string,
  path: string,
): Promise<{ soi: boolean; eoi: boolean; width: number; height: number }> {
  return page.evaluate(
    async ({ folder, path }) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const parts = path.split('/');
      const name = parts.pop() as string;
      for (const p of parts) dir = await dir.getDirectoryHandle(p);
      const file = await (await dir.getFileHandle(name)).getFile();
      const b = new Uint8Array(await file.arrayBuffer());
      const bmp = await createImageBitmap(new Blob([b], { type: 'image/jpeg' }));
      return {
        soi: b[0] === 0xff && b[1] === 0xd8,
        eoi: b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9,
        width: bmp.width,
        height: bmp.height,
      };
    },
    { folder, path },
  );
}

export async function startAndFinish(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished', { timeout: 45_000 });
}

/**
 * Set preferences through the UI-independent storage (a current, version-2
 * document), then reload. The level defaults to Expert, where every control
 * the tests use is visible.
 */
export async function setStoredPrefs(page: Page, prefs: Record<string, unknown>, settings?: Record<string, unknown>) {
  await page.evaluate(
    ({ prefs, settings }) => {
      localStorage.setItem(
        'pixelpareto:settings:v1',
        JSON.stringify({
          version: 2,
          settings: settings ?? {},
          prefs: { workers: 'auto', existingPolicy: 'skip', recursive: false, level: 'expert', ...prefs },
        }),
      );
    },
    { prefs, settings },
  );
  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
}

/** A button in the settings sidebar (e.g. "Find your sweet spot…", which the plan's invitation repeats). */
export function sidebarButton(page: Page, name: string) {
  return page.getByRole('complementary', { name: 'Settings' }).getByRole('button', { name, exact: true });
}

/** Switch the settings sidebar to a level (Simple, Photographer, Expert). */
export async function setLevel(page: Page, level: 'Simple' | 'Photographer' | 'Expert'): Promise<void> {
  const group = page.getByRole('group', { name: 'Settings level' });
  await group.getByText(level, { exact: true }).click();
  await expect(group.getByRole('radio', { name: level })).toBeChecked();
}

/** A file's bytes from OPFS. */
export async function readBytes(page: Page, folder: string, path: string): Promise<Uint8Array> {
  const b64 = await page.evaluate(
    async ({ folder, path }) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const parts = path.split('/');
      const name = parts.pop() as string;
      for (const p of parts) dir = await dir.getDirectoryHandle(p);
      const b = new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
      let s = '';
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
      return btoa(s);
    },
    { folder, path },
  );
  return new Uint8Array(Buffer.from(b64, 'base64'));
}
