/**
 * "Find your sweet spot" with the real WASM encoder: two blind rounds on a
 * small synthetic photo, the reveal, and "Use …" choosing the stop from
 * Simple. Which side shows which stop is injected through the test hook.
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

test('two blind rounds, the reveal, and Use applies the stop', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'ss', [{ path: 'a.tif', tiff: { width: 320, height: 240, seed: 5 } }]);
  await openFolder(page, 'ss');
  // The smaller stop of each pair is A.
  await page.evaluate(() =>
    (
      window as unknown as { __pixelparetoTest: { setSweetSpotRandom(r: () => number): void } }
    ).__pixelparetoTest.setSweetSpotRandom(() => 0),
  );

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
  await expect.poll(() => overview(page, 'jpeg').then((p) => p !== null)).toBe(true);
  const a = await overview(page, 'kept');
  expect(a?.length).toBeGreaterThan(0);
  expect(await overview(page, 'jpeg')).not.toEqual(a);
  await page.keyboard.press('Space');
  await expect(stage).toHaveAttribute('data-show', 'a');

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  // Round 1: B (Balanced) preferred → Balanced vs. Extra detail; B (Q95) preferred → Extra detail.
  await dlg.getByRole('button', { name: 'Prefer B' }).click();
  await expect(dlg).toHaveAttribute('data-round', '2');
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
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
