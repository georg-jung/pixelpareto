/**
 * "Find your sweet spot" with the real WASM encoder: two blind rounds on a
 * small synthetic photo, the reveal, Next photo and the calibration over two
 * photos, and "Use my sweet spot" choosing the stop from Simple; switching
 * photos while a round is prepared, Redo this photo; how Simple shows a
 * remembered sweet spot; a photo that cannot be read; a full calibration over
 * five photos with one exception.
 * Which side shows which stop is fixed by stubbing Math.random.
 */

import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { gotoApp, openFolder, setLevel, setStoredPrefs, sidebarButton, writeFolder } from './helpers';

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

/**
 * Both rounds of the current photo, answers given as buttons after seeing B
 * (Math.random 0: the smaller stop is A). Expects focus on the A/B stage,
 * where it lands by itself after an answer, Next photo or Redo.
 */
async function play(page: Page, first: string, second: string): Promise<void> {
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg.getByRole('group', { name: /^A and B/ })).toBeFocused();
  await page.keyboard.press('b');
  await dlg.getByRole('button', { name: first }).click();
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await page.keyboard.press('b');
  await dlg.getByRole('button', { name: second }).click();
  await expect(dlg).toHaveAttribute('data-state', 'result');
}

test('@layout two blind rounds, the reveal, a second photo, and Use my sweet spot, which Simple then offers', async ({
  page,
}) => {
  await gotoApp(page);
  await writeFolder(page, 'ss', [
    { path: 'a.tif', tiff: { width: 320, height: 240, seed: 5 } },
    { path: 'b.tif', tiff: { width: 160, height: 120, seed: 8 } },
  ]);
  await openFolder(page, 'ss');
  await fixRandom(page, 0);
  const invite = page.getByRole('group', { name: 'Not sure which quality?' });
  await expect(invite).toBeVisible();

  await sidebarButton(page, 'Find your sweet spot…').click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-round', '1');
  // Nothing tells which side is which.
  await expect(dlg.getByText(/Q8\d|Balanced|KB|MB/)).toHaveCount(0);
  // The answers wait until both were seen (A shows first).
  const answers = dlg.getByRole('group', { name: 'Your answer' }).getByRole('button');
  await expect(answers).toHaveCount(3);
  for (const b of await answers.all()) await expect(b).toBeDisabled();
  await expect(dlg.locator('.cmp-status')).toHaveText(/you can answer once you have seen both\.$/);

  // A and B are two different encodes, flipped with the keys at the same view.
  const stage = dlg.getByRole('group', { name: /^A and B/ });
  await expect.poll(() => overview(page, 'kept').then((p) => p !== null)).toBe(true);
  await stage.focus();
  await page.keyboard.press('1');
  await expect(dlg.getByRole('radio', { name: '100%' })).toBeChecked();
  const status = dlg.locator('.cmp-status');
  await page.keyboard.press('a');
  await expect(status).toHaveText('Round 1: showing A.');
  for (const b of await answers.all()) await expect(b).toBeDisabled();
  await page.keyboard.press('b');
  await expect(status).toHaveText('Round 1: showing B. You can answer now.');
  for (const b of await answers.all()) await expect(b).toBeEnabled();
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

  // Round 1: A (Q82) preferred → Smaller files vs. Q82; B (Q82) preferred → Q82.
  await dlg.getByRole('button', { name: 'Prefer A' }).click();
  await expect(dlg).toHaveAttribute('data-round', '2');
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  // Each round starts at Fit, locked again until B is seen.
  await expect(dlg.getByRole('radio', { name: 'Fit' })).toBeChecked();
  await expect(dlg.getByRole('button', { name: 'Prefer B' })).toBeDisabled();
  // Focus left the disabled answer for the stage: the keys still work.
  await page.keyboard.press('b');
  await expect(stage).toHaveAttribute('data-show', 'b');
  await dlg.getByRole('button', { name: 'Prefer B' }).click();

  await expect(dlg).toHaveAttribute('data-state', 'result');
  await expect(dlg.getByRole('heading', { name: 'Your sweet spot', exact: true })).toBeFocused();
  // This photo's answers are folded away.
  const answered = dlg.getByText('How you answered on this photo');
  // Space on its summary opens it (and does not switch A and B).
  const shown = await stage.getAttribute('data-show');
  await answered.focus();
  await page.keyboard.press('Space');
  await expect(dlg.locator('details.ss-answers-detail')).toHaveAttribute('open', '');
  await expect(stage).toHaveAttribute('data-show', shown ?? '');
  const rounds = dlg.locator('.ss-rounds li');
  await expect(rounds).toHaveCount(2);
  await expect(rounds.nth(0)).toHaveText(
    /^Round 1: A was Q82 \([\d.]+ KB\), B was Balanced \([\d.]+ KB\)\. You preferred A\.$/,
  );
  await expect(rounds.nth(1)).toHaveText(
    /^Round 2: A was Smaller files \([\d.]+ KB\), B was Q82 \([\d.]+ KB\)\. You preferred B\.$/,
  );
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Q82 · Between Smaller files and Balanced');
  await expect(rounds.nth(1)).toBeVisible();
  // One photo: the recommendation is this photo's result, said once.
  await expect(dlg.getByText(/^On this photo alone/)).toBeHidden();
  await expect(dlg.locator('[data-result="size"]')).toHaveText(
    /^≈\d+\s%\ssmaller\sthan\sBalanced on this photo · ≈2\.6 MB per 24 MP photo$/,
  );
  await expect(dlg.locator('[data-result="coverage"]')).toHaveText('Enough on this photo (1 of up to 2).');
  // One more photo to convert than were tested: the estimate.
  await expect(dlg.locator('[data-result="folder"]')).toHaveText(
    /^For the 2 photos to convert: ≈[\d.]+ KB instead of ≈[\d.]+ KB \(estimate\)\.$/,
  );
  // Announced, not shown (the reveal says the same).
  await expect(status).toHaveText('Your sweet spot: Q82. Enough on this photo (1 of up to 2).');
  await expect(status).toHaveClass(/sr-only/);
  await expect(dlg.locator('.ss-saved')).toContainText('Your sweet spot');
  // Fewer than 3 photos in the folder: no advice to try 3 to 5.
  await expect(dlg.getByText(/3 to 5 different photos/)).toBeHidden();
  const revealAxe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(revealAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  // Remembered as soon as the result is shown (which ends the invitation).
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect((await stored()).prefs).toMatchObject({ sweetSpot: 82, sweetSpotPhotos: 1 });
  await expect(invite).toBeHidden();

  // Next photo picks the other photo; its rounds start, the first photo stays in the calibration.
  await dlg.getByRole('button', { name: 'Next photo' }).click();
  await expect(dlg.getByLabel('Photo')).toHaveValue('1');
  await expect(dlg).toHaveAttribute('data-round', '1');
  // Up to Balanced on this one (B, then A): the larger result counts.
  await play(page, 'Prefer B', 'Prefer A');
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Balanced · Quality 87');
  await expect(dlg.locator('[data-result="coverage"]')).toHaveText('Enough on both photos (2 of 2).');
  await expect(status).toHaveText('Your sweet spot: Balanced. Enough on both photos (2 of 2).');
  await expect(dlg.getByRole('heading', { name: 'Your sweet spot', exact: true })).toBeFocused();
  // Both photos used: no Next photo; Use my sweet spot is the primary action.
  await expect(dlg.getByRole('button', { name: 'Next photo' })).toBeHidden();
  await expect(dlg.getByRole('button', { name: 'Use my sweet spot' })).toHaveClass(/btn-primary/);
  expect((await stored()).prefs).toMatchObject({ sweetSpot: 87, sweetSpotPhotos: 2 });

  // Redo this photo replaces its result (still two photos).
  await dlg.getByRole('button', { name: 'Redo this photo' }).click();
  await expect(dlg.getByLabel('Photo')).toHaveValue('1');
  // Until it is done again, the other photo's result is remembered.
  expect((await stored()).prefs).toMatchObject({ sweetSpot: 82, sweetSpotPhotos: 1 });
  await play(page, 'Prefer A', 'Prefer B');
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Q82 · Between Smaller files and Balanced');
  await expect(dlg.locator('[data-result="coverage"]')).toHaveText('Enough on both photos (2 of 2).');
  await expect(dlg.locator('[data-result="size"]')).toHaveText(
    /^≈\d+\s%\ssmaller\sthan\sBalanced on your photos · ≈2\.6 MB per 24 MP photo$/,
  );
  // Folded again at each reveal; from the second photo on it names this photo's own result.
  await expect(dlg.locator('details.ss-answers-detail')).not.toHaveAttribute('open');
  await answered.click();
  await expect(dlg.getByText('On this photo alone: Q82.')).toBeVisible();
  // Every photo to convert was tested: no estimate.
  await expect(dlg.locator('[data-result="folder"]')).toBeHidden();
  expect((await stored()).prefs).toMatchObject({ sweetSpot: 82, sweetSpotPhotos: 2 });

  await dlg.getByRole('button', { name: 'Use my sweet spot' }).click();
  await expect(dlg).toBeHidden();
  expect((await stored()).settings).toMatchObject({ quality: 82, chroma: 'auto', targetSsimulacra2: null });
  // The plan's settings line names it as Simple does.
  await expect(page.locator('.settings-line')).toHaveText(/^Your sweet spot · Q82 /);

  // Simple offers it as a fourth choice, selected, and after a reload too.
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload();
      await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
    }
    const choice = page.getByRole('radio', { name: 'Your sweet spot' });
    await expect(choice).toBeChecked();
    await expect(choice).toHaveAccessibleDescription(
      /^≈2\.6 MB \(31\s%\ssmaller\sthan\sBalanced\) Based on your visual preference on 2 photos\.$/,
    );
    await expect(page.getByRole('radio', { name: 'Custom' })).toBeHidden();
  }
  // In order of size among the presets.
  await expect(page.locator('.choices .choice:visible [id$="-n"]')).toHaveText([
    'Smaller files',
    'Your sweet spot',
    'Balanced',
    'Extra detail',
  ]);
  // Photographer names the stop after it.
  await setLevel(page, 'Photographer');
  await expect(page.getByRole('slider', { name: 'File size & detail' })).toHaveAttribute(
    'aria-valuetext',
    /^Your sweet spot · Q82, quality 82, 4:2:0, about 2\.6 MB per 24 MP photo/,
  );
  await expect(page.locator('.detail-hint .hint-line').first()).toHaveText('Your sweet spot · Q82');
  // Photographer and Expert mark it on their scale, named in one line.
  await expect(page.locator('.sweet-legend:visible')).toHaveText('Your sweet spot: Q82');
  await expect(page.locator('.stop.is-sweet')).toHaveCount(1);
  await setLevel(page, 'Expert');
  await expect(
    page.getByRole('radiogroup', { name: 'File size & detail' }).getByRole('radio', { name: 'Q82' }),
  ).toHaveAccessibleDescription('Your sweet spot: Q82');
});

test('the invitation: under Start, which keeps the focus; No thanks and a remembered sweet spot end it', async ({
  page,
}) => {
  await gotoApp(page);
  await writeFolder(page, 'inv', [{ path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } }]);
  await openFolder(page, 'inv');
  const start = page.getByRole('button', { name: 'Start', exact: true });
  const invite = page.getByRole('group', { name: 'Not sure which quality?' });
  await expect(invite).toContainText('Find your sweet spot on one of these photos. It takes about two minutes.');
  await expect(start).toBeFocused();
  const [s, i] = [await start.boundingBox(), await invite.boundingBox()];
  expect((i?.y ?? 0) > (s?.y ?? 0)).toBe(true);

  // It opens the same dialog as the sidebar; closing returns to it.
  const open = invite.getByRole('button', { name: 'Find your sweet spot…' });
  await open.click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(open).toBeFocused();

  // No thanks: gone, for good; focus moves to Start.
  await invite.getByRole('button', { name: 'No thanks' }).click();
  await expect(invite).toBeHidden();
  await expect(start).toBeFocused();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect((await stored()).prefs.inviteDismissed).toBe(true);
  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await openFolder(page, 'inv');
  await expect(start).toBeVisible();
  await expect(invite).toHaveCount(0);

  // Not after a sweet spot was found either, nor while running or afterwards.
  await setStoredPrefs(page, { level: 'simple', sweetSpot: 82 });
  await openFolder(page, 'inv');
  await expect(start).toBeVisible();
  await expect(invite).toHaveCount(0);
  await setStoredPrefs(page, { level: 'simple' });
  await openFolder(page, 'inv');
  await expect(invite).toBeVisible();
  await start.click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished');
  await expect(invite).toHaveCount(0);
});

test('switching photos while a round is prepared restarts it; Redo this photo after the reveal', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'ss2', [
    { path: 'a.tif', tiff: { width: 1600, height: 1200, seed: 6 } },
    { path: 'b.tif', tiff: { width: 300, height: 100, seed: 7 } },
  ]);
  await openFolder(page, 'ss2');
  // This time the larger stop is A.
  await fixRandom(page, 0.99);
  await sidebarButton(page, 'Find your sweet spot…').click();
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

  await stage.focus();
  await page.keyboard.press('b');
  await dlg.getByRole('button', { name: 'No visible difference' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await page.keyboard.press('b');
  await dlg.getByRole('button', { name: 'No visible difference' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'result');
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Smaller files · Quality 78');
  await expect(dlg.locator('.ss-rounds li').nth(1)).toHaveText(/^Round 2: A was Q82 .*, B was Smaller files /);

  await dlg.getByRole('button', { name: 'Redo this photo' }).click();
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-round', '1');
  await expect(dlg.getByRole('button', { name: 'Prefer A' })).toBeDisabled();
  expect(await shownLayer(page)).toEqual(['jpeg']);
  await page.keyboard.press('b');
  await expect(stage).toHaveAttribute('data-show', 'b');
  expect(await shownLayer(page)).toEqual(['kept']);
});

test('Simple: the sweet spot tags its preset; its own choice is picked like a preset; Reset forgets it, not No thanks', async ({
  page,
}) => {
  await gotoApp(page);
  const radio = (name: string) => page.getByRole('radio', { name, exact: true });
  await setStoredPrefs(page, { level: 'simple', sweetSpot: 87 });
  await expect(radio('Balanced')).toHaveAccessibleDescription(/^Recommended Your sweet spot /);
  await expect(radio('Extra detail')).not.toHaveAccessibleDescription(/Your sweet spot/);
  await expect(radio('Your sweet spot')).toHaveCount(0);

  // At Fast speed Q82 is Custom; choosing the sweet spot sets Optimized, like a preset.
  await setStoredPrefs(
    page,
    { level: 'simple', sweetSpot: 82, inviteDismissed: true },
    { quality: 82, effort: 'fast' },
  );
  await expect(radio('Custom')).toBeChecked();
  // Stored before the calibration: found on one photo.
  await expect(radio('Your sweet spot')).toHaveAccessibleDescription(/Based on your visual preference on one photo\.$/);
  await page.locator('.choice').filter({ hasText: 'Your sweet spot' }).click();
  await expect(radio('Your sweet spot')).toBeChecked();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect((await stored()).settings).toMatchObject({ quality: 82, effort: 'balanced', progressive: 'standard' });

  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(radio('Balanced')).toBeChecked();
  await expect(page.locator('.choice').filter({ hasText: 'Your sweet spot' })).toBeHidden();
  expect((await stored()).prefs).toMatchObject({ sweetSpot: null, sweetSpotPhotos: null, inviteDismissed: true });
});

test('a photo that cannot be read: the error and Try again, no answers; another photo works', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'ssbad', [
    { path: 'a.tif', text: 'not a tiff at all' },
    { path: 'b.tif', tiff: { width: 64, height: 48, seed: 3 } },
  ]);
  await openFolder(page, 'ssbad');
  await fixRandom(page, 0);
  await sidebarButton(page, 'Find your sweet spot…').click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  await expect(dlg.getByLabel('Photo')).toHaveValue('0');
  await expect(dlg).toHaveAttribute('data-state', 'error', { timeout: 30_000 });
  const error = dlg.getByRole('alert');
  await expect(error).toContainText('Not a supported image file');
  const retry = dlg.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  const answers = dlg.getByRole('group', { name: 'Your answer' }).getByRole('button');
  await expect(answers).toHaveCount(3);
  for (const b of await answers.all()) await expect(b).toBeDisabled();
  // Try again reads it again: still broken. The button hides while it does,
  // so focus moves to the stage (it would stay on a button that did nothing).
  await retry.click();
  await expect(dlg.getByRole('group', { name: /^A and B/ })).toBeFocused();
  await expect(dlg).toHaveAttribute('data-state', 'error', { timeout: 30_000 });
  await expect(error).toContainText('Not a supported image file');
  await expect(retry).toBeVisible();

  // Another photo clears the error and can be compared.
  await dlg.getByLabel('Photo').selectOption('b.tif');
  await expect(error).toBeHidden();
  await expect(retry).toBeHidden();
  await dlg.getByRole('group', { name: /^A and B/ }).focus();
  await play(page, 'Prefer A', 'Prefer B');
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Q82 · Between Smaller files and Balanced');
});

test('five photos: one exception is allowed, then only those five can be chosen', async ({ page }) => {
  await gotoApp(page);
  const names = ['p1.tif', 'p2.tif', 'p3.tif', 'p4.tif', 'p5.tif', 'p6.tif'];
  await writeFolder(
    page,
    'ss5',
    names.map((path, i) => ({ path, tiff: { width: 48, height: 32, seed: i + 1 } })),
  );
  await openFolder(page, 'ss5');
  await fixRandom(page, 0);
  await sidebarButton(page, 'Find your sweet spot…').click();
  const dlg = page.getByRole('dialog', { name: 'Find your sweet spot' });
  const coverage = dlg.locator('[data-result="coverage"]');

  // Balanced on the first photo (B, then A), Q82 on the next four (A, then B).
  await dlg.getByRole('group', { name: /^A and B/ }).focus();
  await play(page, 'Prefer B', 'Prefer A');
  for (let i = 0; i < 4; i++) {
    await dlg.getByRole('button', { name: 'Next photo' }).click();
    await play(page, 'Prefer A', 'Prefer B');
    if (i === 2) {
      // After the fourth photo the largest result (Balanced) still counts.
      await expect(dlg.locator('[data-result="name"]')).toHaveText('Balanced · Quality 87');
      await expect(coverage).toHaveText('Enough on all 4 photos (4 of up to 5).');
    }
  }
  // Up to four photos the largest result counts; at five one exception is allowed.
  await expect(dlg.locator('[data-result="name"]')).toHaveText('Q82 · Between Smaller files and Balanced');
  await expect(coverage).toHaveText('Enough on 4 of 5 photos; on one you preferred Balanced.');
  await expect(dlg.getByRole('button', { name: 'Next photo' })).toBeHidden();
  await expect(dlg.getByRole('button', { name: 'Use my sweet spot' })).toHaveClass(/btn-primary/);
  // Only the five finished photos can be chosen (the spread left out p3).
  const photo = dlg.getByLabel('Photo');
  await expect(photo.locator('option:disabled')).toHaveText(['p3.tif']);

  await dlg.getByRole('button', { name: 'Use my sweet spot' }).click();
  await expect(dlg).toBeHidden();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('pixelpareto:settings:v1') ?? '{}'));
  expect(stored.prefs).toMatchObject({ sweetSpot: 82, sweetSpotPhotos: 5 });
  expect(stored.settings).toMatchObject({ quality: 82 });
});
