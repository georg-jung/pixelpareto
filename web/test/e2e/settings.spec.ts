import { expect, test } from '@playwright/test';
import { gotoApp, openFolder, writeFolder } from './helpers';

const KEY = 'pixelpareto:settings:v1';

test('settings persist across reloads, never include file names, and reset', async ({ page }) => {
  await gotoApp(page);
  const quality = page.getByRole('spinbutton', { name: 'Quality value' });
  await expect(quality).toHaveValue('90');
  await quality.fill('80');
  await quality.press('Enter');
  await page.getByText('Encoder details').click();
  await page
    .locator('label')
    .filter({ hasText: /^4:2:2$/ })
    .click();
  await page.getByRole('switch', { name: 'GPS location' }).check();
  await page
    .locator('label')
    .filter({ hasText: /^Keep both$/ })
    .click();
  await page.getByLabel('Parallel workers', { exact: true }).selectOption('3');

  await writeFolder(page, 'Private Wedding 2026', [{ path: 'secret-name.tif', tiff: { width: 32, height: 32 } }]);
  await openFolder(page, 'Private Wedding 2026');
  await expect(page.locator('.folder-name')).toHaveText('Private Wedding 2026/');
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  expect(stored).not.toContain('Wedding');
  expect(stored).not.toContain('secret-name');

  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await expect(quality).toHaveValue('80');
  await expect(page.getByRole('switch', { name: 'GPS location' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Keep both' })).toBeChecked();
  await page.getByText('Encoder details').click();
  await expect(page.getByRole('radio', { name: '4:2:2' })).toBeChecked();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toHaveValue('3');
  const doc = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), KEY);
  expect(doc).toMatchObject({
    version: 1,
    settings: { quality: 80, chroma: '422', metadata: { location: true } },
    prefs: { existingPolicy: 'keepBoth', workers: 3 },
  });

  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(quality).toHaveValue('90');
  await expect(page.getByRole('switch', { name: 'GPS location' })).not.toBeChecked();
  await expect(page.getByRole('radio', { name: /^Balanced Q/ })).toBeChecked();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toHaveValue('auto');
});

test('corrupt or unknown stored settings fall back to defaults per field', async ({ page }) => {
  await gotoApp(page);
  await page.evaluate((k) => localStorage.setItem(k, '{not json'), KEY);
  await page.reload();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('90');

  await page.evaluate(
    (k) =>
      localStorage.setItem(
        k,
        JSON.stringify({
          version: 1,
          settings: { quality: 'high', chroma: '420', bogus: 1, metadata: { location: 'yes', exif: false } },
          prefs: { workers: 99, recursive: true },
        }),
      ),
    KEY,
  );
  await page.reload();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('90');
  await expect(page.getByRole('switch', { name: 'Camera & capture EXIF' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'GPS location' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Include subfolders' })).toBeChecked();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toHaveValue('auto');
});

test('presets: selecting, custom state, metadata untouched', async ({ page }) => {
  await gotoApp(page);
  const custom = page.locator('.custom-tag');
  await expect(page.getByRole('radio', { name: /^Balanced Q/ })).toBeChecked();
  await expect(custom).toBeHidden();

  await page.getByRole('switch', { name: 'GPS location' }).check();
  await page.locator('.preset').filter({ hasText: 'Compact' }).click();
  await expect(page.getByRole('radio', { name: /^Compact Q/ })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('80');
  await expect(page.getByRole('switch', { name: 'GPS location' })).toBeChecked();

  // Any covered control changed by hand → Custom.
  await page.getByRole('spinbutton', { name: 'Quality value' }).fill('81');
  await page.getByRole('spinbutton', { name: 'Quality value' }).press('Enter');
  await expect(custom).toHaveText('Custom');
  for (const name of ['Balanced', 'High Fidelity', 'Fine Detail', 'Compact']) {
    await expect(page.getByRole('radio', { name: new RegExp(`^${name} Q`) })).not.toBeChecked();
  }
  // Effort is covered by presets too.
  await page.locator('.preset').filter({ hasText: 'High Fidelity' }).click();
  await expect(custom).toBeHidden();
  await page.getByText('Encoder details').click();
  await page
    .locator('label')
    .filter({ hasText: /^Fast$/ })
    .click();
  await expect(custom).toHaveText('Custom');
  // Measurement is not part of presets.
  await page.locator('.preset').filter({ hasText: 'High Fidelity' }).click();
  await page.getByRole('switch', { name: /Measure SSIMULACRA2/ }).check();
  await expect(custom).toBeHidden();
  const target = page.getByRole('switch', { name: /Target quality/ });
  await target.check();
  await expect(custom).toHaveText('Custom');
  await page.locator('.preset').filter({ hasText: 'High Fidelity' }).click();
  await expect(target).not.toBeChecked();
  await expect(custom).toBeHidden();
});

test('settings are locked while a batch runs', async ({ page }) => {
  await gotoApp(page);
  await page.evaluate((k) => {
    localStorage.setItem(
      k,
      JSON.stringify({ version: 1, settings: { progressive: 'search', measure: 'full' }, prefs: { workers: 1 } }),
    );
  }, KEY);
  await page.reload();
  const files = Array.from({ length: 3 }, (_, i) => ({
    path: `p${i}.tif`,
    tiff: { width: 1200, height: 800, seed: i },
  }));
  await writeFolder(page, 'lock', files);
  await openFolder(page, 'lock');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByText('Settings are locked while a batch runs.')).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toBeDisabled();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'paused');
  await expect(page.getByRole('radio', { name: /^Balanced Q/ })).toBeDisabled();
  await expect(page.getByRole('switch', { name: 'Include subfolders' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Explain: Subfolders' })).toBeEnabled();
  const help = page.getByRole('button', { name: 'Explain: Quality', exact: true });
  await help.click();
  await expect(page.getByRole('dialog', { name: 'Quality' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished', { timeout: 45_000 });
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toBeEnabled();
});
