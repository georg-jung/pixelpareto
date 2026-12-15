import { expect, test } from '@playwright/test';
import {
  type FileSpec,
  gotoApp,
  guardNetwork,
  hashFile,
  inspectJpeg,
  listFolder,
  openFolder,
  setStoredPrefs,
  startAndFinish,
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
  await expect(page.locator('.sum-title')).toHaveText(/Converted 4 photos/);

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
  await expect(page.getByText('Every TIFF in this folder already has its JPEG')).toBeVisible();

  await setStoredPrefs(page, { existingPolicy: 'keepBoth' });
  await openFolder(page, 'again');
  await expect(page.locator('.fact-main .fact-n')).toHaveText('2');
  await startAndFinish(page);
  const names = (await listFolder(page, 'again')).map((e) => e.path);
  expect(names).toEqual(['a (2).jpg', 'a.jpg', 'a.tif', 'b (2).jpg', 'b.jpg', 'b.tif']);

  const oldHash = await hashFile(page, 'again', 'a.jpg');
  await setStoredPrefs(page, { existingPolicy: 'replace' }, { quality: 70 });
  await openFolder(page, 'again');
  await expect(page.getByText('existing JPEGs replaced')).toBeVisible();
  await startAndFinish(page);
  expect(await hashFile(page, 'again', 'a.jpg')).not.toEqual(oldHash);
  expect((await listFolder(page, 'again')).length).toBe(6);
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
  await expect(page.locator('.sum-title')).toHaveText(/Converted 2 photos/);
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

test('cancel discards in-flight work and leaves no partial files', async ({ page }) => {
  await gotoApp(page);
  const files: FileSpec[] = [];
  for (let i = 0; i < 6; i++) files.push({ path: `big${i}.tif`, tiff: { width: 1400, height: 900, seed: i } });
  files.push({ path: '.stale.jpg.pixelpareto-partial', text: 'left over from a crash' });
  files.push({ path: '.hidden-user-file', text: 'not ours' });
  await writeFolder(page, 'cancel', files);
  // One worker, slow settings: the batch is still running when we cancel.
  await setStoredPrefs(page, { workers: 1 }, { effort: 'max', progressive: 'search', measure: 'full' });
  await openFolder(page, 'cancel');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'running');
  // Wait until one file is done and the next is in progress.
  await expect(page.locator('.counts')).toContainText(/^[1-5] done/, { timeout: 45_000 });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'cancelled');
  await expect(page.locator('.sum-title')).toHaveText(/Cancelled\./);

  const entries = await listFolder(page, 'cancel');
  const names = entries.map((e) => e.path);
  expect(names.filter((n) => n.endsWith('.pixelpareto-partial'))).toEqual([]);
  expect(names).toContain('.hidden-user-file');
  const jpegs = names.filter((n) => n.endsWith('.jpg'));
  expect(jpegs.length).toBeGreaterThanOrEqual(1);
  expect(jpegs.length).toBeLessThan(6);
  for (const j of jpegs) expect(await inspectJpeg(page, 'cancel', j)).toMatchObject({ soi: true, eoi: true });

  // Continue converts the rest and skips what is done.
  await setStoredPrefs(page, { workers: 4 });
  await openFolder(page, 'cancel');
  await expect(page.locator('.fact-main .fact-n')).toHaveText(String(6 - jpegs.length));
  await startAndFinish(page);
  expect((await listFolder(page, 'cancel')).filter((e) => e.path.endsWith('.jpg')).length).toBe(6);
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

test('target SSIMULACRA2 mode: quality is only the start, details show the search', async ({ page }) => {
  await gotoApp(page);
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
