/**
 * Screenshots for review and the README (synthetic data only).
 * Run with: SCREENSHOTS=1 npx playwright test screenshots
 * Output: web/screenshots/<state>-<project>.png
 */
import { expect, type Page, test } from '@playwright/test';
import { type FileSpec, gotoApp, openFolder, setStoredPrefs, writeFolder } from './helpers';

test.skip(!process.env.SCREENSHOTS, 'set SCREENSHOTS=1 to capture screenshots');

/** The committed set; SCREENSHOTS=all captures every state at every size. */
const KEEP = new Set([
  '1-empty-desktop',
  '2-plan-desktop',
  '3-running-desktop',
  '4-done-desktop',
  '4-done-laptop',
  '1-empty-narrow',
  '4-done-narrow',
]);

const shot = async (page: Page, name: string, project: string, fullPage = false) => {
  if (process.env.SCREENSHOTS !== 'all' && !KEEP.has(`${name}-${project}`)) return;
  await page.screenshot({ path: `screenshots/${name}-${project}.png`, fullPage });
};

function shoot(n: number, w = 600, h = 400): FileSpec[] {
  const names = ['Ridge at dawn', 'Harbor lights', 'Market', 'Old town', 'Ferry', 'Dune grass', 'Lighthouse'];
  const files: FileSpec[] = [];
  for (let i = 0; i < n; i++) {
    const base = `2026-06-14_${String(i + 1).padStart(4, '0')}_${names[i % names.length]?.replace(/ /g, '-')}`;
    files.push({ path: `${base}.tif`, tiff: { width: w, height: h, seed: i + 1 } });
  }
  return files;
}

test('@layout screenshots', async ({ page }, info) => {
  test.setTimeout(180_000);
  const p = info.project.name;
  await gotoApp(page);
  await shot(page, '1-empty', p, p === 'narrow');

  await setStoredPrefs(page, { workers: 2, level: 'simple' }, { measure: 'full' });
  const files = shoot(24);
  files.push({ path: '2026-06-14_0003_Market.jpg', text: 'existing' });
  files.push({ path: 'broken-export.tif', text: 'not an image' });
  await writeFolder(page, 'Coast 2026-06', files);
  await openFolder(page, 'Coast 2026-06');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  await shot(page, '2-plan', p);

  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('.counts')).toContainText(/^[3-9] done|^1\d done/, { timeout: 60_000 });
  await shot(page, '3-running', p);

  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished', { timeout: 120_000 });
  await page.getByRole('button', { name: /0002_Harbor-lights\.tif ?, Done/ }).click();
  await page.mouse.move(0, 0);
  await shot(page, '4-done', p, p !== 'desktop');
});
