import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { jpegExif, readIfd0, TAG } from '../support/exif';
import {
  type FileSpec,
  gotoApp,
  guardNetwork,
  hashFile,
  inspectJpeg,
  listFolder,
  openFolder,
  readBytes,
  setLevel,
  setStoredPrefs,
  startAndFinish,
  withoutRelaxedSimd,
  writeFolder,
} from './helpers';

const small = (seed: number, extra: Partial<{ width: number; height: number; bits: 8 | 16 }> = {}) => ({
  width: 120,
  height: 80,
  seed,
  ...extra,
});

test('converts a folder: names, valid JPEGs, collisions, existing files, sources untouched', async ({
  page,
  baseURL,
}) => {
  const foreign = guardNetwork(page, baseURL as string);
  await gotoApp(page);
  const files: FileSpec[] = [
    { path: 'IMG_0001.tif', tiff: small(1) },
    { path: 'IMG_0002.TIF', tiff: small(2, { bits: 8 }) },
    { path: 'pano.tif', tiff: small(3, { width: 200, height: 60 }) },
    { path: 'pano.tiff', tiff: small(4) },
    { path: 'done.tif', tiff: small(5) },
    { path: 'done.jpg', text: 'an existing JPEG that must not be touched' },
    { path: 'notes.txt', text: 'ignored' },
    { path: 'sub/inner.tif', tiff: small(6) },
  ];
  await writeFolder(page, 'shoot', files);
  const before = await Promise.all(['IMG_0001.tif', 'pano.tif', 'done.jpg'].map((p) => hashFile(page, 'shoot', p)));

  await openFolder(page, 'shoot');
  await expect(page.getByText('JPEGs will be written into')).toBeVisible();
  await expect(page.locator('.fact-main .fact-n')).toHaveText('4');
  await expect(page.getByText('already converted → skipped')).toBeVisible();
  await expect(page.getByText('renamed to avoid a name collision')).toBeVisible();

  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText('✓ 4 photos converted.');

  const names = (await listFolder(page, 'shoot')).map((e) => e.path);
  expect(names).toEqual([
    'IMG_0001.jpg',
    'IMG_0001.tif',
    'IMG_0002.TIF',
    'IMG_0002.jpg',
    'done.jpg',
    'done.tif',
    'notes.txt',
    'pano.tif',
    'pano.tif.jpg',
    'pano.tiff',
    'pano.tiff.jpg',
    'sub/inner.tif',
  ]);
  for (const [name, w, h] of [
    ['IMG_0001.jpg', 120, 80],
    ['IMG_0002.jpg', 120, 80],
    ['pano.tif.jpg', 200, 60],
    ['pano.tiff.jpg', 120, 80],
  ] as const) {
    expect(await inspectJpeg(page, 'shoot', name)).toEqual({ soi: true, eoi: true, width: w, height: h });
  }
  const after = await Promise.all(['IMG_0001.tif', 'pano.tif', 'done.jpg'].map((p) => hashFile(page, 'shoot', p)));
  expect(after).toEqual(before);
  expect(foreign).toEqual([]);
});

test('re-running skips finished files; keep-both and replace policies', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'again', [
    { path: 'a.tif', tiff: small(1) },
    { path: 'b.tif', tiff: small(2) },
  ]);
  await openFolder(page, 'again');
  await startAndFinish(page);

  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await openFolder(page, 'again');
  await expect(page.locator('.fact-main .fact-n')).toHaveText('0');
  await expect(page.getByText('Every source image in this folder already has its JPEG')).toBeVisible();
  await expect(page.getByText('To convert them again, choose Replace')).toBeVisible();
  // Simple does not show the choice: the message says where it is.
  await expect(page.locator('.plan-empty')).toContainText('under Photographer → "Existing JPEGs"');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();

  await setStoredPrefs(page, { existingPolicy: 'keepBoth' });
  await openFolder(page, 'again');
  await expect(page.locator('.fact-main .fact-n')).toHaveText('2');
  await startAndFinish(page);
  const names = (await listFolder(page, 'again')).map((e) => e.path);
  expect(names).toEqual(['a (2).jpg', 'a.jpg', 'a.tif', 'b (2).jpg', 'b.jpg', 'b.tif']);

  const oldHash = await hashFile(page, 'again', 'a.jpg');
  await setStoredPrefs(page, {}, { quality: 70 });
  const policy = page.getByRole('group', { name: 'Existing JPEGs' });
  await policy.getByText('Replace', { exact: true }).click();
  await openFolder(page, 'again');
  await expect(page.locator('.fact-warn').getByText('existing JPEGs replaced')).toBeVisible();
  const start = page.locator('#start');
  await expect(start).toHaveText('Replace 2 JPEGs and start');
  await expect(start).toHaveClass(/btn-danger/);
  // Replace chosen in the panel during this visit: no confirmation.
  await start.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
  const replacedHash = await hashFile(page, 'again', 'a.jpg');
  expect(replacedHash).not.toEqual(oldHash);
  expect((await listFolder(page, 'again')).length).toBe(6);
});

test('a Replace saved from an earlier visit is confirmed once before overwriting', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'saved', [
    { path: 'a.tif', tiff: small(1) },
    { path: 'b.tif', tiff: small(2) },
    { path: 'a.jpg', text: 'old' },
    { path: 'b.jpg', text: 'old' },
  ]);
  await setStoredPrefs(page, { existingPolicy: 'replace' });
  const policy = page.getByRole('group', { name: 'Existing JPEGs' });
  await expect(policy.getByRole('radio', { name: 'Replace' })).toBeChecked();
  await openFolder(page, 'saved');
  const start = page.locator('#start');
  await expect(start).toHaveText('Replace 2 JPEGs and start');
  await expect(start).toHaveClass(/btn-danger/);
  const dialog = page.getByRole('dialog', { name: 'Replace existing JPEGs?' });
  const confirm = dialog.getByRole('button', { name: 'Replace and start' });

  const oldHash = await hashFile(page, 'saved', 'a.jpg');
  await start.click();
  await expect(confirm).toBeDisabled(); // first check: well within the 1.5 s lock
  await expect(dialog).toContainText('2 existing JPEGs will be overwritten');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'ready');
  expect(await hashFile(page, 'saved', 'a.jpg')).toEqual(oldHash);

  await start.click();
  await expect(confirm).toBeDisabled();
  await expect(confirm).toBeEnabled({ timeout: 5000 });
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
  expect(await hashFile(page, 'saved', 'a.jpg')).not.toEqual(oldHash);
  expect((await listFolder(page, 'saved')).length).toBe(4);

  // Confirmed for the rest of this visit: no second dialog.
  await openFolder(page, 'saved');
  await expect(start).toHaveText('Replace 2 JPEGs and start');
  await start.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
});

test('Start distinguishes an empty leftover from one existing JPEG', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'leftover', [
    { path: 'a.tif', tiff: small(1) },
    { path: 'a.jpg', text: '' },
  ]);
  await openFolder(page, 'leftover');
  await expect(page.getByText('empty leftover JPEGs → will be replaced')).toBeVisible();
  await expect(page.locator('#start')).not.toHaveClass(/btn-danger/);
  await startAndFinish(page);

  await writeFolder(page, 'leftover', [{ path: 'b.tif', tiff: small(2) }]);
  await setLevel(page, 'Photographer');
  await page.getByRole('group', { name: 'Existing JPEGs' }).getByText('Replace', { exact: true }).click();
  await openFolder(page, 'leftover');
  await expect(page.locator('#start')).toHaveText('Replace 1 JPEG and start');
});

test('invalid files fail with a reason, valid ones succeed, retry works', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'mixed', [
    { path: 'good.tif', tiff: small(1) },
    { path: 'fake.tif', text: 'not a tiff at all' },
    { path: 'cut.tif', base64: Buffer.from('II*\0\x08\0\0\0\x05\0').toString('base64') },
    { path: 'good2.tif', tiff: small(2) },
  ]);
  await openFolder(page, 'mixed');
  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText('✓ 2 photos converted.');
  await expect(page.locator('.failed-box')).toContainText('2 files failed');
  const names = (await listFolder(page, 'mixed')).map((e) => e.path);
  expect(names).toEqual(['cut.tif', 'fake.tif', 'good.jpg', 'good.tif', 'good2.jpg', 'good2.tif']);

  // The failure reason is shown in the row details.
  await page.getByRole('button', { name: /fake\.tif ?, Failed/ }).click();
  await expect(page.locator('.tdetail')).toContainText('Not a supported image file');
  await expect(page.locator('.tdetail')).toContainText('unsupported-format');

  await page.getByRole('button', { name: /Retry 2 failed files/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
  await expect(page.locator('.failed-box')).toContainText('2 files failed');
});

test('cancel discards unfinished work, keeps foreign files, and Continue finishes without duplicates', async ({
  page,
}) => {
  await gotoApp(page);
  const files: FileSpec[] = [];
  for (let i = 0; i < 6; i++) files.push({ path: `big${i}.tif`, tiff: { width: 1400, height: 900, seed: i } });
  // A fresh partial of another writer (e.g. another run in progress) must survive.
  files.push({ path: '.other.jpg.f00d-1.pixelpareto-partial', text: 'another writer' });
  files.push({ path: '.hidden-user-file', text: 'not ours' });
  await writeFolder(page, 'cancel', files);
  // One worker, slow settings (scan search + measurement): still running when we cancel.
  // Keep both is the policy where a re-plan would duplicate finished files.
  await setStoredPrefs(
    page,
    { workers: 1, existingPolicy: 'keepBoth' },
    { progressive: 'search', measure: 'full', quality: 93 },
  );
  await openFolder(page, 'cancel');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'running');
  // Wait until one file is done and the next is in progress.
  await expect(page.locator('.counts')).toContainText(/^[1-5] done/, { timeout: 45_000 });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'cancelled');
  await expect(page.locator('.sum-title')).toHaveText(/Cancelled\. \d JPEGs? written\./);

  const names = (await listFolder(page, 'cancel')).map((e) => e.path);
  expect(names.filter((n) => n.endsWith('.pixelpareto-partial'))).toEqual(['.other.jpg.f00d-1.pixelpareto-partial']);
  expect(names).toContain('.hidden-user-file');
  const jpegs = names.filter((n) => n.endsWith('.jpg'));
  expect(jpegs.length).toBeGreaterThanOrEqual(1);
  expect(jpegs.length).toBeLessThan(6);
  for (const j of jpegs) expect(await inspectJpeg(page, 'cancel', j)).toMatchObject({ soi: true, eoi: true });
  const summaryDone = Number((await page.locator('.sum-title').textContent())?.match(/(\d) JPEG/)?.[1]);
  expect(summaryDone).toBe(jpegs.length);

  // Continue (no reload, no rescan): the remaining files of the same plan.
  await page.getByRole('button', { name: /^Continue \(\d+ left\)$/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished', { timeout: 60_000 });
  const after = (await listFolder(page, 'cancel')).map((e) => e.path);
  expect(after.filter((n) => n.endsWith('.jpg'))).toEqual([
    'big0.jpg',
    'big1.jpg',
    'big2.jpg',
    'big3.jpg',
    'big4.jpg',
    'big5.jpg',
  ]);
  expect(after.filter((n) => n.endsWith('.pixelpareto-partial'))).toEqual(['.other.jpg.f00d-1.pixelpareto-partial']);
});

test('header probes work in the browser: small photos run in parallel up to the worker count', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(
    page,
    'roomy',
    Array.from({ length: 4 }, (_, i) => ({ path: `r${i}.tif`, tiff: small(20 + i, { width: 640, height: 480 }) })),
  );
  await setStoredPrefs(page, { workers: 4 });
  await page.evaluate(() => {
    type Hook = { controller: { subscribe(f: () => void): () => void; stats(): { active: number } } };
    const w = window as unknown as { __pixelparetoTest: Hook; __maxActive: number };
    const { controller } = w.__pixelparetoTest;
    w.__maxActive = 0;
    controller.subscribe(() => {
      w.__maxActive = Math.max(w.__maxActive, controller.stats().active);
    });
  });
  await openFolder(page, 'roomy');
  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText(/Converted 4 photos/);
  // If header reads failed, every file would have unknown dimensions and run alone.
  const maxActive = await page.evaluate(() => (window as unknown as { __maxActive: number }).__maxActive);
  expect(maxActive).toBeGreaterThan(1);
  expect(maxActive).toBeLessThanOrEqual(4);
});

test('writes without FileSystemHandle.move (direct atomic write path)', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'nomove', [{ path: 'a.tif', tiff: small(1) }]);
  await openFolder(page, 'nomove', { useMove: false });
  await startAndFinish(page);
  expect((await listFolder(page, 'nomove')).map((e) => e.path)).toEqual(['a.jpg', 'a.tif']);
  expect(await inspectJpeg(page, 'nomove', 'a.jpg')).toMatchObject({ soi: true, eoi: true });
});

test('subfolders are converted in place when enabled; measurement shows metrics', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'tree', [
    { path: 'top.tif', tiff: small(1) },
    { path: 'day1/a.tif', tiff: small(2) },
    { path: 'day1/deeper/b.tif', tiff: small(3) },
    { path: '.lightroom/c.tif', tiff: small(4) },
  ]);
  await setStoredPrefs(page, { recursive: true }, { measure: 'full' });
  await openFolder(page, 'tree');
  await expect(page.locator('.fact-main .fact-n')).toHaveText('3');
  await startAndFinish(page);
  const names = (await listFolder(page, 'tree')).map((e) => e.path);
  expect(names).toEqual([
    '.lightroom/c.tif',
    'day1/a.jpg',
    'day1/a.tif',
    'day1/deeper/b.jpg',
    'day1/deeper/b.tif',
    'top.jpg',
    'top.tif',
  ]);
  await expect(page.locator('.summary')).toContainText('average SSIMULACRA2');
  await expect(page.locator('.files')).toHaveClass(/has-metrics/);
});

test('without relaxed SIMD (Safari) the plain SIMD build converts and measures', async ({ page }) => {
  await withoutRelaxedSimd(page);
  await gotoApp(page);
  await expect(page.locator('.engine')).toHaveText(/ · SIMD$/);
  await writeFolder(page, 'plain', [{ path: 'p.tif', tiff: small(5) }]);
  await setStoredPrefs(page, {}, { measure: 'full' });
  await openFolder(page, 'plain');
  await startAndFinish(page);
  await expect(page.locator('.summary')).toContainText('average SSIMULACRA2');
});

test('target SSIMULACRA2 mode: quality is only the start, details show the search', async ({ page }) => {
  await gotoApp(page);
  await setLevel(page, 'Expert');
  await page.getByText('Encoder details').click();
  await page.getByRole('switch', { name: /Target quality/ }).check();
  await expect(page.getByRole('spinbutton', { name: 'Target SSIMULACRA2 score' })).toHaveValue('85');
  await expect(page.getByText(/Only the starting point/)).toBeVisible();
  await page.getByRole('spinbutton', { name: 'Target SSIMULACRA2 score' }).fill('80');
  await page.getByRole('spinbutton', { name: 'Target SSIMULACRA2 score' }).press('Enter');

  await writeFolder(page, 'target', [{ path: 't.tif', tiff: { width: 160, height: 120, seed: 4 } }]);
  await openFolder(page, 'target');
  await expect(page.locator('.settings-line')).toContainText('target SSIMULACRA2 80');
  await startAndFinish(page);
  await page.getByRole('button', { name: /t\.tif ?, Done/ }).click();
  const detail = page.locator('.tdetail');
  await expect(detail).toContainText('Target search');
  await expect(detail).toContainText('SSIMULACRA2 80');
  await expect(detail).toContainText(/reached|not reached/);
  await expect(detail).toContainText(/Q\d+(\.\d)? chosen/);
  expect(await inspectJpeg(page, 'target', 't.jpg')).toMatchObject({ soi: true, eoi: true, width: 160 });
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect(stored.settings.targetSsimulacra2).toBe(80);
});

test('metadata of a Lightroom-style TIFF survives, GPS and place names do not', async ({ page }) => {
  const fixture = readFileSync(
    fileURLToPath(new URL('../../../crates/pixelpareto-core/tests/fixtures/metadata/lr-le.tif', import.meta.url)),
  );
  // The fixture really has GPS (else this test would prove nothing).
  expect(readIfd0(new Uint8Array(fixture)).tags.has(TAG.GpsIfd)).toBe(true);
  expect(fixture.includes('Exampletown')).toBe(true);

  await gotoApp(page);
  await writeFolder(page, 'meta', [{ path: 'lr.tif', base64: fixture.toString('base64') }]);
  await openFolder(page, 'meta');
  await startAndFinish(page);

  const jpeg = await readBytes(page, 'meta', 'lr.jpg');
  const exif = jpegExif(jpeg);
  expect(exif).not.toBeNull();
  expect(exif?.ascii(TAG.Make)).toBeTruthy();
  expect(`${exif?.ascii(TAG.Make)} ${exif?.ascii(TAG.Model)}`).toContain('Fictional');
  expect(exif?.tags.has(TAG.ExifIfd)).toBe(true);
  expect(exif?.tags.has(TAG.GpsIfd)).toBe(false);
  const text = Buffer.from(jpeg).toString('latin1');
  expect(text).not.toContain('Exampletown');
  expect(text).not.toMatch(/GPSLatitude|GPSLongitude/);
  expect(text).toContain('<x:xmpmeta'); // XMP kept

  await page.getByRole('button', { name: /lr\.tif ?, Done/ }).click();
  const detail = page.locator('.tdetail');
  await expect(detail).toContainText('Fictional Optics FX-1');
  await expect(detail).toContainText('2024:06:01');
  await expect(detail).toContainText('GPS location');
  await expect(detail).toContainText(/Location\s*removed/);
  await expect(detail).toContainText('ProPhoto RGB');
});

test('Minimal photo information keeps creator and copyright but no capture data', async ({ page }) => {
  const fixture = readFileSync(
    fileURLToPath(new URL('../../../crates/pixelpareto-core/tests/fixtures/metadata/lr-le.tif', import.meta.url)),
  );
  // The fixture has capture data and camera names to lose.
  expect(fixture.includes('2024:06:01')).toBe(true);
  expect(fixture.includes('Fictional Optics')).toBe(true);

  await gotoApp(page);
  await setLevel(page, 'Photographer');
  await page.getByRole('group', { name: 'Photo information' }).getByText('Minimal', { exact: true }).click();
  await writeFolder(page, 'minimal', [{ path: 'lr.tif', base64: fixture.toString('base64') }]);
  await openFolder(page, 'minimal');
  await startAndFinish(page);

  const jpeg = await readBytes(page, 'minimal', 'lr.jpg');
  const exif = jpegExif(jpeg);
  expect(exif?.ascii(TAG.Artist)).toBe('Erika Example');
  expect(exif?.ascii(TAG.Copyright)).toBe('(c) 2024 Erika Example');
  expect(exif?.tags.has(TAG.Make)).toBe(false);
  expect(exif?.tags.has(TAG.GpsIfd)).toBe(false);
  const text = Buffer.from(jpeg).toString('latin1');
  expect(text).toContain('<dc:rights>'); // XMP with copyright only
  expect(text).toContain('ICC_PROFILE');
  // No capture date (Exif or XMP), camera, lens, keywords or title.
  for (const gone of ['2024:06:01', '2024-06-01', 'Fictional', 'lighthouse', 'Lighthouse at dusk']) {
    expect(text).not.toContain(gone);
  }
});
