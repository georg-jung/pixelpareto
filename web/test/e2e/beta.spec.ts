/**
 * Public-beta additions: footer links, voluntary feedback, the inspectable
 * diagnostics report, the desktop app preview after a successful batch, and
 * the screens for mobile visitors and unsupported browsers. All outbound
 * paths are links the user clicks; the app itself fetches nothing.
 */

import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { devices, expect, type Page, test } from '@playwright/test';
import { gotoApp, guardNetwork, openFolder, TEST_SITE as SITE, startAndFinish, writeFolder } from './helpers';

const VERSION = (
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
).version;
const MAC_UA = devices['Desktop Safari'].userAgent;

async function seriousViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function storedPrefs(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}').prefs);
}

const footer = (page: Page) => page.getByRole('contentinfo');

test('@layout footer: site links, prefilled feedback and an inspectable diagnostics report', async ({
  page,
  baseURL,
  context,
}) => {
  const foreign = guardNetwork(page, baseURL as string);
  await gotoApp(page);
  const nav = footer(page).getByRole('navigation', { name: 'About and feedback' });
  await expect(nav.getByRole('link', { name: 'How it works' })).toHaveAttribute('href', `${SITE}/technology/`);
  await expect(nav.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', `${SITE}/privacy/`);
  // It says where feedback goes.
  const feedback = nav.getByRole('link', { name: 'Feedback (public GitHub issue)' });
  await expect(feedback).toHaveAttribute('target', '_blank');
  const url = new URL((await feedback.getAttribute('href')) as string);
  expect(url.origin + url.pathname).toBe('https://github.com/georg-jung/pixelpareto/issues/new');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual({ template: 'beta-feedback.yml', version: VERSION, level: 'simple', browser: 'Chrome' });
  // The form exists and has a field for every prefilled value, so link and form cannot drift apart.
  const form = readFileSync(new URL(`../../../.github/ISSUE_TEMPLATE/${params.template}`, import.meta.url), 'utf8');
  for (const id of ['version', 'level', 'browser', 'diagnostics']) expect(form).toMatch(new RegExp(`\\bid: ${id}\\n`));
  // The prefilled level follows the sidebar when the link is used.
  await page.getByRole('group', { name: 'Settings level' }).getByText('Expert', { exact: true }).click();
  await feedback.focus();
  await expect(feedback).toHaveAttribute('href', /level=expert/);

  // A batch with a private-looking folder and file names, then the report.
  await writeFolder(page, 'Smith Wedding', [
    { path: 'IMG_0042 Jane.tif', tiff: { width: 64, height: 48, seed: 1 } },
    { path: 'broken Jane.tif', text: 'not a TIFF' },
  ]);
  await openFolder(page, 'Smith Wedding');
  await startAndFinish(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await footer(page).getByRole('button', { name: 'Copy diagnostics…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Diagnostics' });
  await expect(dlg).toBeVisible();
  const text = dlg.getByRole('textbox', { name: 'Diagnostics report' });
  await expect(text).toHaveAttribute('readonly', '');
  const report = await text.inputValue();
  expect(report).toContain('result: done=1 failed=1');
  expect(report).toContain('level: expert');
  expect(report).toContain('errors: unsupported-format×1');
  expect(report).toContain('inputs: TIFF-16bit-None×1');
  for (const secret of ['Smith', 'Wedding', 'IMG_0042', 'Jane', 'broken']) expect(report).not.toContain(secret);
  expect(await seriousViolations(page)).toEqual([]);
  await dlg.getByRole('button', { name: 'Copy to clipboard' }).click();
  await expect(dlg.getByRole('status')).toHaveText('Copied. Paste it into your feedback if you like.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(report);
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(footer(page).getByRole('button', { name: 'Copy diagnostics…' })).toBeFocused();
  expect(foreign).toEqual([]);
});

test.describe('on a Mac', () => {
  test.use({ userAgent: MAC_UA });

  test('@layout desktop preview: after a successful batch only, dismissed for good', async ({ page }) => {
    await gotoApp(page);
    // A failed file: no preview, but the feedback line.
    await writeFolder(page, 'mixed', [
      { path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } },
      { path: 'b.tif', text: 'broken' },
    ]);
    await openFolder(page, 'mixed');
    // Never mid-batch or in the plan.
    await expect(page.getByText('Make this part of your Lightroom workflow.')).toHaveCount(0);
    await startAndFinish(page);
    const summary = page.locator('.summary');
    await expect(summary.getByText('Something wrong?')).toBeVisible();
    await expect(summary).toContainText('Send feedback (a public GitHub issue; needs a GitHub account)');
    await expect(summary.getByRole('link', { name: 'Send feedback' })).toHaveAttribute('href', /beta-feedback\.yml/);
    await expect(summary.getByText('Make this part of your Lightroom workflow.')).toHaveCount(0);

    // A clean batch: the preview, worded as a plan, with its link to the site.
    await writeFolder(page, 'clean', [
      { path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } },
      { path: 'b.tif', tiff: { width: 48, height: 64, seed: 2 } },
    ]);
    await openFolder(page, 'clean');
    await startAndFinish(page);
    const note = page.getByRole('complementary', { name: 'Make this part of your Lightroom workflow.' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('We’re exploring PixelPareto for Mac');
    await expect(note).toContainText('Planned as a one-time purchase of $29; this browser app stays free.');
    const more = note.getByRole('link', { name: 'Tell me more →' });
    await expect(more).toHaveAttribute('href', `${SITE}/desktop/`);
    await expect(more).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(summary.getByText('How did it go?')).toBeVisible();
    expect(await seriousViolations(page)).toEqual([]);

    // Keyboard: No thanks hides it and keeps focus in the summary.
    await note.getByRole('button', { name: 'No thanks' }).focus();
    await page.keyboard.press('Enter');
    await expect(note).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check folder again' })).toBeFocused();
    expect((await storedPrefs(page)).desktopNoteDismissed).toBe(true);

    // Remembered across reloads and batches; Reset to defaults keeps it.
    await page.reload();
    await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
    await page.getByRole('button', { name: 'Reset to defaults' }).click();
    await writeFolder(page, 'again', [{ path: 'c.tif', tiff: { width: 64, height: 48, seed: 3 } }]);
    await openFolder(page, 'again');
    await startAndFinish(page);
    await expect(page.locator('.sum-title')).toHaveText('✓ 1 photo converted.');
    await expect(page.getByText('Make this part of your Lightroom workflow.')).toHaveCount(0);
    expect((await storedPrefs(page)).desktopNoteDismissed).toBe(true);
  });

  for (const editor of ['darktable', 'lightroom'] as const) {
    test(`the preview speaks of Lightroom Classic only to its users, not to ${editor}`, async ({ page }) => {
      await gotoApp(page);
      await page.getByRole('combobox', { name: 'Your photo editor' }).selectOption(editor);
      await writeFolder(page, 'ed', [{ path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } }]);
      await openFolder(page, 'ed');
      await startAndFinish(page);
      const note = page.getByRole('complementary', { name: 'Make this part of your editor’s export.' });
      await expect(note).toContainText('watched export folders');
      await expect(note).not.toContainText('Lightroom');
    });
  }

  test('Tell me more counts as an answer: the preview is not shown again', async ({ page }) => {
    await gotoApp(page);
    await writeFolder(page, 'one', [{ path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } }]);
    await openFolder(page, 'one');
    await startAndFinish(page);
    const more = page.getByRole('link', { name: 'Tell me more →' });
    await expect(more).toHaveAttribute('href', `${SITE}/desktop/`);
    // Click it without opening the site.
    await more.evaluate((a) => a.addEventListener('click', (e) => e.preventDefault()));
    await more.click();
    // Answered: gone now, and not shown again.
    await expect(more).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check folder again' })).toBeFocused();
    expect((await storedPrefs(page)).desktopNoteDismissed).toBe(true);
  });
});

test('the desktop preview is for Mac users only', async ({ page }) => {
  // Playwright's Desktop Chrome reports Windows.
  await gotoApp(page);
  await writeFolder(page, 'win', [{ path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } }]);
  await openFolder(page, 'win');
  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText('✓ 1 photo converted.');
  await expect(page.getByText('Make this part of your Lightroom workflow.')).toHaveCount(0);
});

test('explains what is needed when the browser cannot run PixelPareto', async ({ page }) => {
  await page.addInitScript(() => {
    WebAssembly.validate = () => false;
  });
  await page.goto('./');
  const alert = page.getByRole('alert').filter({ hasText: 'cannot run PixelPareto' });
  await expect(alert).toContainText('Chrome or Edge write the JPEGs straight into your folder');
  await expect(alert.getByRole('link', { name: /blind comparison/ })).toHaveAttribute('href', `${SITE}/compare/`);
  // The footer does not wait for an engine that will never load.
  await expect(footer(page).getByText('engine unavailable')).toBeVisible();
  // The landing does not promise a test that cannot run here.
  await expect(page.getByText('Not sure how much quality you need?')).toHaveCount(0);
  await expect(page.getByText('Download mode.')).toHaveCount(0);
});

test.describe('on a phone', () => {
  const { defaultBrowserType: _, ...pixel } = devices['Pixel 7'];
  test.use(pixel);

  test('mobile visitors learn what PixelPareto needs and can try the comparison', async ({ page, baseURL }) => {
    const foreign = guardNetwork(page, baseURL as string);
    await gotoApp(page);
    const note = page.getByRole('note').filter({ hasText: 'PixelPareto is made for a computer.' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('Open this page on a desktop computer');
    await expect(note.getByRole('link', { name: /Try the blind comparison/ })).toHaveAttribute(
      'href',
      `${SITE}/compare/`,
    );
    // One explanation, not two.
    await expect(page.getByText('Download mode.')).toHaveCount(0);
    expect(await seriousViolations(page)).toEqual([]);
    const { sw, w } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
    expect(sw).toBeLessThanOrEqual(w);
    expect(foreign).toEqual([]);
  });
});
