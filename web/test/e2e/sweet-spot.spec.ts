/**
 * "Find your sweet spot" with the real WASM encoder: two blind rounds on a
 * small synthetic photo, the reveal, and "Use …" choosing the stop from
 * Simple; switching photos while a round is prepared, and Start over.
 * Which side shows which stop is fixed by stubbing Math.random.
 */

import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { gotoApp, openFolder, writeFolder } from './helpers';

/** RGBA of a layer's overview canvas (null while not drawn). */
function overview(page: Page, layer: 'kept' | 'jpeg'): Promise<number[] | null> {
  return page.evaluate((layer) => {
    const c = document.querySelector<HTMLCanvasElement>(`dialog .cmp-layer[data-layer="${layer}"] .cmp-ov`);
    if (!c || c.width === 0 || c.hidden) return null;
    return [...(c.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, c.width, c.height).data];
  }, layer);
}

/** Which side shows the smaller stop of each pair: A with 0, B with 0.99. */
const fixRandom = (page: Page, value: number) =>
  page.evaluate((value) => {
    Math.random = () => value;
  }, value);

/** The layer on screen: `kept` holds the smaller stop of the pair, `jpeg` the larger. */
const shownLayer = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('dialog .cmp-layer')]
      .filter((l) => !l.hidden)
      .map((l) => l.dataset.layer),
  );

test('@layout two blind rounds, the reveal, and Use applies the stop', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'ss', [{ path: 'a.tif', tiff: { width: 320, height: 240, seed: 5 } }]);
  await openFolder(page, 'ss');
  await fixRandom(page, 0);

  await page.getByRole('button', { name: 'Find your sweet spot…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-round', '1');
  // Nothing tells which side is which.
  await expect(dlg.getByText(/Q8\d|Balanced|KB|MB/)).toHaveCount(0);

  // A and B are two different encodes, flipped with the keys at the same view.
  const stage = dlg.getByRole('group', { name: /^A and B/ });
  await expect.poll(() => overview(page, 'kept').then((p) => p !== null)).toBe(true);
  await stage.focus();
  await page.keyboard.press('b');
  await expect(stage).toHaveAttribute('data-show', 'b');
  await expect(dlg.getByRole('radio', { name: 'B' })).toBeChecked();
  expect(await shownLayer(page)).toEqual(['jpeg']);
  await expect.poll(() => overview(page, 'jpeg').then((p) => p !== null)).toBe(true);
  const a = await overview(page, 'kept');
  expect(a?.length).toBeGreaterThan(0);
  expect(await overview(page, 'jpeg')).not.toEqual(a);
  await page.keyboard.press('Space');
  await expect(stage).toHaveAttribute('data-show', 'a');
  // Space on a form control keeps its own meaning.
  await dlg.getByRole('radio', { name: 'Fit' }).focus();
  await page.keyboard.press('Space');
  await expect(stage).toHaveAttribute('data-show', 'a');

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  // Round 1: B (Balanced) preferred → Balanced vs. Extra detail; B (Q95) preferred → Extra detail.
  await dlg.getByRole('button', { name: 'Prefer B' }).click();
  await expect(dlg).toHaveAttribute('data-round', '2');
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  // Focus left the disabled answer for the stage: the keys still work.
  await page.keyboard.press('b');
  await expect(stage).toHaveAttribute('data-show', 'b');
  await dlg.getByRole('button', { name: 'Prefer B' }).click();

  await expect(dlg).toHaveAttribute('data-state', 'result');
  const rounds = dlg.locator('.ss-rounds li');
  await expect(rounds).toHaveCount(2);
  await expect(rounds.nth(0)).toHaveText(
    /^Round 1: A was Q82 \([\d.]+ KB\), B was Balanced \([\d.]+ KB\)\. You preferred B\.$/,
  );
  await expect(rounds.nth(1)).toHaveText(
    /^Round 2: A was Balanced \([\d.]+ KB\), B was Extra detail \([\d.]+ KB\)\. You preferred B\.$/,
  );
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Extra detail · Quality 95');
  await expect(dlg.locator('[data-result="size"]')).toHaveText(
    /^≈6\.8 MB per 24 MP photo · 78\s%\slarger\sthan\sBalanced$/,
  );
  await expect(dlg.locator('.cmp-status')).toHaveText(/^Your sweet spot: Extra detail, ≈6\.8 MB per 24 MP photo\.$/);

  await dlg.getByRole('button', { name: 'Use Extra detail' }).click();
  await expect(dlg).toBeHidden();
  const s = await page.evaluate(() =>
    (
      window as unknown as { __pixelparetoTest: { getSettings(): Record<string, unknown> } }
    ).__pixelparetoTest.getSettings(),
  );
  expect(s).toMatchObject({ quality: 95, chroma: 'auto', targetSsimulacra2: null });
  await expect(page.getByRole('radio', { name: 'Extra detail' })).toBeChecked();
});

test('switching photos while a round is prepared restarts it; Start over after the reveal', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'ss2', [
    { path: 'a.tif', tiff: { width: 1600, height: 1200, seed: 6 } },
    { path: 'b.tif', tiff: { width: 300, height: 100, seed: 7 } },
  ]);
  await openFolder(page, 'ss2');
  // This time the larger stop is A.
  await fixRandom(page, 0.99);
  await page.getByRole('button', { name: 'Find your sweet spot…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  // The 2 MP photo is still being encoded when the other one is chosen.
  await expect(dlg).toHaveAttribute('data-state', 'preparing');
  await dlg.getByLabel('Photo').selectOption('b.tif');
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-round', '1');
  const stage = dlg.getByRole('group', { name: 'A and B of b.tif' });
  // Both layers show b.tif (3:1), not the first photo (4:3).
  for (const layer of ['kept', 'jpeg'] as const) {
    await expect
      .poll(() =>
        page.evaluate((layer) => {
          const c = document.querySelector<HTMLCanvasElement>(`dialog .cmp-layer[data-layer="${layer}"] .cmp-ov`);
          return c && c.height > 0 ? Math.round(c.width / c.height) : 0;
        }, layer),
      )
      .toBe(3);
  }

  await dlg.getByRole('button', { name: 'No visible difference' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await dlg.getByRole('button', { name: 'No visible difference' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'result');
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Smaller files · Quality 78');
  await expect(dlg.locator('.ss-rounds li').nth(1)).toHaveText(/^Round 2: A was Q82 .*, B was Smaller files /);

  await dlg.getByRole('button', { name: 'Start over' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-round', '1');
  await expect(dlg.getByRole('button', { name: 'Prefer A' })).toBeVisible();
  expect(await shownLayer(page)).toEqual(['jpeg']);
  await page.keyboard.press('b');
  await expect(stage).toHaveAttribute('data-show', 'b');
  expect(await shownLayer(page)).toEqual(['kept']);
});
