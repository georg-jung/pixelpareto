import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { makeTiff } from '../support/tiff';
import { gotoApp, guardNetwork, openFolder, setLevel, startAndFinish, writeFolder } from './helpers';

async function seriousViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function noHorizontalOverflow(page: Page) {
  const { sw, w } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(sw).toBeLessThanOrEqual(w);
}

test('@layout starts, initializes the WASM engine and stays on its own origin', async ({ page, baseURL }) => {
  const foreign = guardNetwork(page, baseURL as string);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await gotoApp(page);
  await expect(page.getByRole('heading', { name: 'Drop a folder of photos here' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeVisible();
  await expect(page.locator('.engine')).toContainText('zenjpeg');
  // Chromium has relaxed SIMD, so it gets that build (web/src/worker/client.ts).
  await expect(page.locator('.engine')).toContainText('relaxed SIMD');
  await expect(page.getByText('Your photos never leave this device:')).toBeVisible();
  await expect(page.getByText('Everything runs on this device. Your photos never leave it.')).toBeVisible();
  await noHorizontalOverflow(page);
  // The worker script is fetched and started from a blob: URL, so the page CSP applies to it.
  const workerLoads = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('convert.worker'))
      .map((e) => (e as PerformanceResourceTiming).initiatorType),
  );
  expect(workerLoads).toContain('fetch');
  expect(errors).toEqual([]);
  expect(foreign).toEqual([]);
});

test('@layout landing: the editor choice switches the actions, keeps the layout and is remembered', async ({
  page,
}) => {
  await gotoApp(page);
  await expect(page.getByText('16-bit TIFF exports from your photo editor')).toBeVisible();
  const section = page.getByRole('region', { name: 'Exporting from your editor' });
  await expect(section).toBeVisible();
  await expect(section).toContainText(
    'Export full-resolution, 16-bit RGB TIFF, preferably sRGB, with all metadata; PixelPareto removes GPS, serial numbers and edit history itself.',
  );
  const editor = section.getByRole('combobox', { name: 'Your photo editor' });
  await expect(editor).toHaveValue('lightroomClassic');
  await noHorizontalOverflow(page);

  // Lightroom Classic: the preset downloads.
  const preset = section.getByRole('link', { name: 'Download export preset' });
  await expect(preset).toHaveAttribute('download', 'PixelPareto 16-bit TIFF.lrtemplate');
  const [download] = await Promise.all([page.waitForEvent('download'), preset.click()]);
  expect(download.suggestedFilename()).toBe('PixelPareto 16-bit TIFF.lrtemplate');
  expect(await download.failure()).toBeNull();

  const show = section.getByRole('button', { name: 'Show detailed instructions' });
  await show.click();
  const dlg = page.getByRole('dialog', { name: 'Exporting from Lightroom Classic' });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByRole('link', { name: 'download the export preset' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(show).toBeFocused();

  // Other editors have no preset; the section keeps its size.
  const box = await section.boundingBox();
  for (const value of ['lightroom', 'captureOne', 'darktable', 'other']) {
    await editor.selectOption(value);
    await expect(preset).toBeHidden();
    await expect(show).toBeVisible();
    expect(await section.boundingBox()).toEqual(box);
  }
  expect(await seriousViolations(page)).toEqual([]);

  // Remembered across a reload, as one short value.
  await editor.selectOption('darktable');
  await page.reload();
  await expect(editor).toHaveValue('darktable');
  await expect(preset).toBeHidden();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect(stored.prefs.editor).toBe('darktable');
  await show.click();
  await expect(page.getByRole('dialog', { name: 'Exporting from darktable' })).toBeVisible();
});

test('@layout export guide: every editor has its own steps; switching inside updates the landing', async ({ page }) => {
  await gotoApp(page);
  await page.getByRole('button', { name: 'Export guide' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toHaveAccessibleName('Exporting from Lightroom Classic');
  const editor = dlg.getByRole('combobox', { name: 'Editor' });
  const expected: [string, string, RegExp][] = [
    ['lightroom', 'Exporting from Lightroom', /Custom Settings.*TIF.*16-bit/s],
    ['captureOne', 'Exporting from Capture One', /Export Recipes.*16 bit.*None or ZIP/s],
    ['darktable', 'Exporting from darktable', /the default is 8 bit.*unsigned integer.*not a linear, PQ or HLG/s],
    ['other', 'Exporting from another editor', /16 bits per channel.*Photoshop.*Affinity Photo.*DxO PhotoLab/s],
    ['lightroomClassic', 'Exporting from Lightroom Classic', /User Presets.*16 bits\/component.*All Metadata/s],
  ];
  for (const [value, title, text] of expected) {
    await editor.selectOption(value);
    await expect(dlg).toHaveAccessibleName(title);
    await expect(dlg.locator('.steps > li')).toHaveCount(6);
    await expect(dlg).toContainText(text);
    await noHorizontalOverflow(page);
    expect(await seriousViolations(page)).toEqual([]);
  }
  // Settings are named where the current level shows them; people are not filtered.
  await expect(dlg).toContainText('Convert to sRGB under Color in Photographer');
  await expect(dlg).toContainText('Names of people and face areas tagged in your editor are kept');
  await editor.selectOption('captureOne');
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  const guideBtn = page.getByRole('button', { name: 'Export guide' });
  await expect(guideBtn).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Your photo editor' })).toHaveValue('captureOne');
  await expect(page.getByRole('link', { name: 'Download export preset' })).toBeHidden();

  await setLevel(page, 'Photographer');
  await guideBtn.click();
  await expect(dlg).toHaveAccessibleName('Exporting from Capture One');
  await expect(dlg).toContainText('Convert to sRGB under Color');
  await expect(dlg).not.toContainText('in Photographer');
  await page.keyboard.press('Escape');

  await setLevel(page, 'Expert');
  await guideBtn.click();
  await expect(dlg).toContainText('Wide gamut → sRGB under Color');
  await expect(dlg).not.toContainText('Convert to sRGB');
});

test('@layout keyboard: Tab walks the file rows in order across the virtualized window', async ({ page }) => {
  await gotoApp(page);
  const files = Array.from({ length: 60 }, (_, i) => ({
    path: `f${String(i).padStart(3, '0')}.tif`,
    text: 'placeholder, not converted in this test',
  }));
  await writeFolder(page, 'many', files);
  await openFolder(page, 'many');
  const first = page.getByRole('button', { name: /^f000\.tif/ });
  await first.focus();
  for (let i = 1; i <= 40; i++) {
    await page.keyboard.press('Tab');
    const name = await page.evaluate(() => document.activeElement?.textContent ?? '');
    expect(name).toContain(`f${String(i).padStart(3, '0')}.tif`);
  }
  for (let i = 39; i >= 30; i--) {
    await page.keyboard.press('Shift+Tab');
    const name = await page.evaluate(() => document.activeElement?.textContent ?? '');
    expect(name).toContain(`f${String(i).padStart(3, '0')}.tif`);
  }
});

test('@layout accessibility: no serious or critical axe violations', async ({ page }) => {
  await gotoApp(page);
  expect(await seriousViolations(page)).toEqual([]);
  for (const level of ['Photographer', 'Expert', 'Simple'] as const) {
    await setLevel(page, level);
    expect(await seriousViolations(page)).toEqual([]);
  }

  await writeFolder(page, 'a11y', [
    { path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } },
    { path: 'b.tif', text: 'broken' },
  ]);
  await openFolder(page, 'a11y');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await noHorizontalOverflow(page);

  await startAndFinish(page);
  await page.getByRole('button', { name: /a\.tif ?, Done/ }).click();
  await expect(page.locator('.tdetail')).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await noHorizontalOverflow(page);

  await page.getByRole('button', { name: 'Explain: Photo information' }).click();
  await expect(page.getByRole('dialog', { name: 'Metadata' })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
});

test('@layout keyboard only: choose folder, start, read the result, open help', async ({ page }) => {
  // The native picker cannot be automated; stand in with an OPFS folder.
  await page.addInitScript(() => {
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () =>
      (await navigator.storage.getDirectory()).getDirectoryHandle('kb');
  });
  await gotoApp(page);
  await writeFolder(page, 'kb', [
    { path: 'one.tif', tiff: { width: 64, height: 48, seed: 1 } },
    { path: 'two.tif', tiff: { width: 64, height: 48, seed: 2 } },
  ]);

  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  for (let i = 0; i < 8 && (await focused()) !== 'Choose folder…'; i++) await page.keyboard.press('Tab');
  expect(await focused()).toBe('Choose folder…');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
  await expect(page.locator('.sum-title')).toHaveText('✓ 2 photos converted.');
  await expect(page.locator('.summary button').first()).toBeFocused();

  // Open a row's details with the keyboard.
  const row = page.getByRole('button', { name: /one\.tif ?, Done/ });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.tdetail')).toContainText('one.jpg');

  // Help dialog: opens, traps focus, Esc closes and focus returns.
  const help = page.getByRole('button', { name: 'Explain: JPEG quality' });
  await help.focus();
  await page.keyboard.press('Enter');
  const dlg = page.getByRole('dialog', { name: 'Quality presets' });
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('dialog'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(help).toBeFocused();
});

test('fallback mode without showDirectoryPicker: folder input and downloads', async ({ page, baseURL }, testInfo) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.showDirectoryPicker;
    delete (Object.getPrototypeOf(window) as Record<string, unknown>).showDirectoryPicker;
    delete (Window.prototype as unknown as Record<string, unknown>).showDirectoryPicker;
  });
  const foreign = guardNetwork(page, baseURL as string);
  await gotoApp(page);
  await expect(page.getByText('Download mode.')).toBeVisible();

  const dir = testInfo.outputPath('Export');
  mkdirSync(join(dir, 'nested'), { recursive: true });
  writeFileSync(join(dir, 'first.tif'), makeTiff({ width: 80, height: 60, seed: 1 }));
  writeFileSync(join(dir, 'second.tif'), makeTiff({ width: 60, height: 80, seed: 2 }));
  writeFileSync(join(dir, 'second.jpg'), 'existing');
  writeFileSync(join(dir, 'nested', 'third.tif'), makeTiff({ width: 40, height: 40, seed: 3 }));
  writeFileSync(join(dir, 'nested', 'first.tif'), makeTiff({ width: 40, height: 30, seed: 4 }));
  await page.locator('#folder-input').setInputFiles(dir);

  await expect(page.locator('.dest')).toContainText('offered as a download');
  await expect(page.locator('.fact-main .fact-n')).toHaveText('1');
  // With subfolders, equal names from different folders get distinct download names.
  await setLevel(page, 'Photographer');
  await page.getByRole('switch', { name: 'Include subfolders' }).check();
  await expect(page.locator('.fact-main .fact-n')).toHaveText('3');
  const nested = page.locator('.rowbtn').filter({ hasText: 'nested/first.tif' });
  await expect(nested.locator('.fout')).toHaveText('→ nested_first.jpg');
  await nested.click();
  await expect(page.locator('.tdetail')).toContainText('Will be downloaded as nested_first.jpg.');
  const downloads: { name: string; bytes: Buffer }[] = [];
  page.on('download', async (d) => {
    const path = await d.path();
    const { readFileSync } = await import('node:fs');
    downloads.push({ name: d.suggestedFilename(), bytes: readFileSync(path) });
  });
  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText('✓ 3 JPEGs offered for download.');
  await expect(page.locator('.tdetail').getByText('nested_first.jpg', { exact: true })).toBeVisible();
  await expect.poll(() => downloads.length).toBe(3);
  expect(downloads.map((d) => d.name).sort()).toEqual(['first.jpg', 'nested_first.jpg', 'third.jpg']);
  for (const d of downloads) expect([...d.bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  expect(foreign).toEqual([]);
});

test('explains clearly when WebAssembly SIMD is missing', async ({ page }) => {
  await page.addInitScript(() => {
    const original = WebAssembly.validate;
    WebAssembly.validate = (bytes: BufferSource) => {
      const b = new Uint8Array(bytes instanceof ArrayBuffer ? bytes : (bytes as ArrayBufferView).buffer);
      // The SIMD probe contains the 0xfd (SIMD) opcode prefix.
      return b.includes(0xfd) ? false : original(bytes);
    };
  });
  await page.goto('./');
  await expect(page.getByRole('alert').filter({ hasText: 'SIMD' })).toContainText('lacks WebAssembly SIMD');
});
