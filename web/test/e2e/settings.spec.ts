import { expect, type Page, test } from '@playwright/test';
import { gotoApp, openFolder, setLevel, setStoredPrefs, sidebarButton, startAndFinish, writeFolder } from './helpers';

const KEY = 'pixelpareto:settings:v1';

const storedDoc = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), KEY);

/** Expert's shortcuts to the seven detail stops. */
const stops = (page: Page) => page.getByRole('radiogroup', { name: 'File size & detail' });

test('settings persist across reloads, never include file names, and reset', async ({ page }) => {
  await gotoApp(page);
  await page.getByRole('combobox', { name: 'Your photo editor' }).selectOption('captureOne');
  await setLevel(page, 'Expert');
  const quality = page.getByRole('spinbutton', { name: 'Quality value' });
  await expect(quality).toHaveValue('87');
  await quality.fill('80');
  await quality.press('Enter');
  await page.getByText('Encoder details').click();
  await page
    .locator('label')
    .filter({ hasText: /^4:2:2$/ })
    .click();
  await page.getByRole('switch', { name: 'GPS location' }).check();
  // GPS without EXIF: a hint, no automatic change.
  const gpsHint = page.locator('.warn-hint:visible');
  await expect(gpsHint).toHaveCount(0);
  await page.getByRole('switch', { name: 'Camera & capture EXIF' }).uncheck();
  await expect(gpsHint).toHaveText('GPS coordinates need camera & capture data (EXIF), which is off.');
  await expect(page.getByRole('switch', { name: 'GPS location' })).toBeChecked();
  await page.getByRole('switch', { name: 'Camera & capture EXIF' }).check();
  await expect(gpsHint).toHaveCount(0);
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
  expect(await storedDoc(page)).toMatchObject({
    version: 2,
    settings: { quality: 80, chroma: '422', metadata: { location: true } },
    prefs: { existingPolicy: 'keepBoth', workers: 3, level: 'expert', editor: 'captureOne' },
  });

  // Reset restores settings and preferences, but keeps the chosen level and editor.
  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(quality).toHaveValue('87');
  await expect(page.getByRole('radio', { name: 'Expert' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'GPS location' })).not.toBeChecked();
  await expect(stops(page).getByRole('radio', { name: 'Balanced' })).toBeChecked();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toHaveValue('auto');
  expect(await storedDoc(page)).toMatchObject({ prefs: { workers: 'auto', level: 'expert', editor: 'captureOne' } });
});

test('corrupt or unknown stored settings fall back to defaults per field', async ({ page }) => {
  await gotoApp(page);
  await page.evaluate((k) => localStorage.setItem(k, '{not json'), KEY);
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Simple' })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Balanced/ })).toBeChecked();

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
  // Not a preset with default metadata → Expert; invalid fields of a version-1
  // document take the defaults of that time (quality 90).
  await expect(page.getByRole('radio', { name: 'Expert' })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('90');
  await expect(page.getByRole('switch', { name: 'Camera & capture EXIF' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'GPS location' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Include subfolders' })).toBeChecked();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toHaveValue('auto');
});

test('Expert: shortcuts to the seven detail stops, applied like the Photographer slider', async ({ page }) => {
  await gotoApp(page);
  await setLevel(page, 'Expert');
  const group = stops(page);
  const stop = (name: string) => group.getByRole('radio', { name, exact: true });
  const quality = page.getByRole('spinbutton', { name: 'Quality value' });
  const checked = group.getByRole('radio', { checked: true });
  // The same scale and names as Photographer: presets by name, the others by quality.
  for (const name of ['Q70', 'Smaller files', 'Q82', 'Balanced', 'Q90', 'Extra detail', 'Q98']) {
    await expect(stop(name)).toHaveCount(1);
  }
  await expect(group.getByRole('radio')).toHaveCount(7);
  await expect(stop('Balanced')).toBeChecked();

  await page.getByRole('switch', { name: 'GPS location' }).check();
  await group.getByText('Smaller files', { exact: true }).click();
  await expect(stop('Smaller files')).toBeChecked();
  await expect(quality).toHaveValue('78');
  await expect(page.getByRole('switch', { name: 'GPS location' })).toBeChecked();

  // A stop is quality and automatic chroma: speed stays, and the stop with it.
  await page.getByText('Encoder details').click();
  const pick = (g: string, label: string) =>
    page.getByRole('group', { name: g }).getByText(label, { exact: true }).click();
  await pick('Effort', 'Fast');
  await expect(stop('Smaller files')).toBeChecked();
  await group.getByText('Q90', { exact: true }).click();
  await expect(quality).toHaveValue('90');
  expect((await storedDoc(page)).settings).toMatchObject({ quality: 90, chroma: 'auto', effort: 'fast' });
  // Off the scale: another quality, or a chroma that is not the automatic one at this quality.
  await quality.fill('81');
  await quality.press('Enter');
  await expect(checked).toHaveCount(0);
  await group.getByText('Q90', { exact: true }).click();
  await pick('Chroma subsampling', '4:4:4');
  await expect(stop('Q90')).toBeChecked(); // auto is 4:4:4 at Q90
  await pick('Chroma subsampling', '4:2:0');
  await expect(checked).toHaveCount(0);

  // Target mode is off the scale; a stop turns it off.
  const measure = page.getByRole('switch', { name: /Measure fidelity/ });
  const target = page.getByRole('switch', { name: /Target quality/ });
  await group.getByText('Extra detail', { exact: true }).click();
  await target.check();
  await expect(checked).toHaveCount(0);
  // Target mode always measures: shown on and disabled, stored setting untouched.
  await expect(measure).toBeChecked();
  await expect(measure).toBeDisabled();
  await expect.poll(async () => (await storedDoc(page)).settings.measure).toBe('off');
  await group.getByText('Extra detail', { exact: true }).click();
  await expect(target).not.toBeChecked();
  await expect(stop('Extra detail')).toBeChecked();
  await expect(measure).not.toBeChecked();
  await expect(measure).toBeEnabled();
  expect((await storedDoc(page)).settings).toMatchObject({ quality: 95, chroma: 'auto', targetSsimulacra2: null });

  // The remembered sweet spot is marked and named.
  await setStoredPrefs(page, { level: 'expert', sweetSpot: 82 });
  await expect(stop('Q82')).toHaveAccessibleDescription('Your sweet spot: Q82');
  await expect(stop('Balanced')).toHaveAccessibleDescription('');
  await expect(page.locator('.sweet-legend:visible')).toHaveText('Your sweet spot: Q82');
});

test('levels: Simple by default, presets, Customize, Expert, persistence; switching never changes settings', async ({
  page,
}) => {
  await gotoApp(page);
  const levels = page.getByRole('group', { name: 'Settings level' });
  await expect(levels.getByRole('radio', { name: 'Simple' })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Balanced/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Smaller files' })).toHaveAccessibleDescription(
    '≈2.4 MB (38 % smaller than Balanced) For sharing and the web.',
  );
  await expect(page.getByRole('radio', { name: 'Balanced' })).toHaveAccessibleDescription(
    'Recommended ≈3.8 MB Hard to tell from the original. For everyday use.',
  );
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveCount(0);
  // Simple: only the guided comparison, right under the presets; usable once a folder is open,
  // with the reason in its place (no jump) until then.
  const sweet = sidebarButton(page, 'Find your sweet spot…');
  await expect(sweet).toBeDisabled();
  await expect(sweet).toHaveAccessibleDescription('Open a folder to compare on your own photos.');
  await expect(sidebarButton(page, 'Compare side by side…')).toHaveCount(0);
  // Unavailable, it stays focusable but does nothing: click, Enter or Space.
  await sweet.click({ force: true });
  await sweet.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(sweet).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Below the reason line: it keeps its height when the text changes.
  const below = page
    .getByRole('complementary', { name: 'Settings' })
    .getByRole('heading', { name: 'Photo information' });
  const y = (await below.boundingBox())?.y;

  await writeFolder(page, 'lv', [{ path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } }]);
  await openFolder(page, 'lv');
  await expect(sweet).toBeEnabled();
  await expect(sweet).toHaveAccessibleDescription('Two blind A/B rounds on one of your photos.');
  expect((await below.boundingBox())?.y).toBe(y);
  const line = page.locator('.settings-line');
  await expect(line).toContainText('Balanced · Q87 · 4:4:4');
  await page.locator('.choice').filter({ hasText: 'Extra detail' }).click();
  await expect(line).toContainText('Extra detail · Q95 · 4:4:4');

  // Customize → Photographer (focus follows), on the stop that equals the preset.
  await page.getByRole('button', { name: 'Customize settings' }).click();
  await expect(levels.getByRole('radio', { name: 'Photographer' })).toBeChecked();
  await expect(levels.getByRole('radio', { name: 'Photographer' })).toBeFocused();
  const detail = page.getByRole('slider', { name: 'File size & detail' });
  // The comparison has no-break spaces: it wraps as a whole.
  await expect(detail).toHaveAttribute(
    'aria-valuetext',
    'Extra detail, quality 95, 4:4:4, about 6.8 MB per 24 MP photo, 78\u00a0%\u00a0larger\u00a0than\u00a0Balanced',
  );
  // The description adds only what the value text lacks: the purpose.
  await expect(detail).toHaveAccessibleDescription('For very close inspection and fine textures.');
  // Name, size, comparison, purpose; quality and chroma only in tooltip and value text.
  const hint = page.locator('.detail-hint');
  await expect(hint).toHaveText(
    'Extra detail ≈6.8 MB per 24 MP photo 78\u00a0%\u00a0larger\u00a0than\u00a0Balanced For very close inspection and fine textures.',
  );
  await expect(hint).not.toContainText(/quality|Q\d|4:[24]:[024]/i);
  // Seven stops with Balanced in the middle; only the three presets are labelled.
  await expect(detail).toHaveAttribute('max', '6');
  await expect(page.locator('.stops .stop')).toHaveText(['', 'Smaller files', '', 'Balanced', '', 'Extra detail', '']);
  await detail.press('ArrowLeft');
  await detail.press('ArrowLeft');
  await expect(detail).toHaveValue('3');
  // Balanced compares with nothing.
  await expect(detail).toHaveAttribute(
    'aria-valuetext',
    'Balanced (recommended), quality 87, 4:4:4, about 3.8 MB per 24 MP photo',
  );
  await expect(detail).toHaveAccessibleDescription('Hard to tell from the original. For everyday use.');
  await detail.press('ArrowRight');
  // Unnamed stops: everything is in the value text, no description.
  await expect(detail).toHaveAttribute(
    'aria-valuetext',
    'Between Balanced and Extra detail, quality 90, 4:4:4, about 4.5 MB per 24 MP photo, 18\u00a0%\u00a0larger\u00a0than\u00a0Balanced',
  );
  await expect(detail).not.toHaveAttribute('aria-describedby');
  // Nothing else becomes its description either (e.g. a tooltip).
  await expect(detail).toHaveAccessibleDescription('');
  await expect(line).toContainText('Custom · Q90 · 4:4:4');
  const speed = page.getByRole('group', { name: 'Speed' });
  await expect(speed.getByRole('radio')).toHaveCount(2);
  await speed.getByText('Fast', { exact: true }).click();
  // Sizes were measured with Optimized speed: Fast shows none (progressive stays standard).
  await expect(detail).toHaveAttribute('aria-valuetext', 'Between Balanced and Extra detail, quality 90, 4:4:4');
  await expect(hint).toHaveText('Between Balanced and Extra detail');
  expect((await storedDoc(page)).settings).toMatchObject({ effort: 'fast', progressive: 'standard' });
  await page.getByRole('group', { name: 'Photo information' }).getByText('Personal library', { exact: true }).click();
  // No preset turns GPS on: only its own switch, which sits under the choice and does not leave the preset.
  const gps = page.getByRole('switch', { name: 'Include GPS location' });
  await expect(gps).not.toBeChecked();
  await gps.check();
  await expect(
    page.getByRole('group', { name: 'Photo information' }).getByRole('radio', { name: 'Personal library' }),
  ).toBeChecked();

  // Switching levels changes nothing in the settings.
  const before = (await storedDoc(page)).settings;
  expect(before).toMatchObject({
    quality: 90,
    effort: 'fast',
    metadata: { location: true, serialNumbers: true, copyright: true, people: true },
  });
  await setLevel(page, 'Simple');
  const customRadio = page.getByRole('radio', { name: 'Custom', exact: true });
  await expect(customRadio).toBeChecked();
  await expect(customRadio).toHaveAccessibleDescription('Q90 · 4:4:4 · Fast');
  await expect(page.getByRole('switch', { name: 'Include GPS location' })).toBeChecked();
  // Personal library is a preset, not custom photo information; Simple names what it keeps.
  await expect(page.getByText('Custom photo information (see Photographer).')).toBeHidden();
  await expect(
    page.getByText(
      'Photo information: Personal library, which keeps camera serial numbers and names of people (see Photographer).',
    ),
  ).toBeVisible();
  await setLevel(page, 'Expert');
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('90');
  await expect(page.getByRole('switch', { name: 'Edit history (develop settings)' })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Camera & lens serial numbers' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Creator and copyright' })).toBeChecked();
  // Personal library keeps people.
  const people = page.getByRole('switch', { name: 'People (names and face areas)' });
  await expect(people).toBeChecked();
  await people.uncheck();
  expect((await storedDoc(page)).settings.metadata.people).toBe(false);
  await people.check();
  await expect(page.getByLabel('Parallel workers', { exact: true })).toBeVisible();
  expect((await storedDoc(page)).settings).toEqual(before);

  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await expect(levels.getByRole('radio', { name: 'Expert' })).toBeChecked();
  expect((await storedDoc(page)).settings).toEqual(before);
});

test('custom Expert settings survive Simple and Photographer; the resting stop can be chosen', async ({ page }) => {
  await gotoApp(page);
  await setLevel(page, 'Expert');
  const quality = page.getByRole('spinbutton', { name: 'Quality value' });
  await quality.fill('88');
  await quality.press('Enter');
  await page.getByText('Encoder details').click();
  const pick = (group: string, label: string) =>
    page.getByRole('group', { name: group }).getByText(label, { exact: true }).click();
  await pick('Chroma subsampling', '4:2:2');
  await pick('Progressive', 'Search');
  await pick('Effort', 'Fast');
  await page.getByRole('switch', { name: /Measure fidelity/ }).check();
  const original = (await storedDoc(page)).settings;
  expect(original).toMatchObject({
    quality: 88,
    chroma: '422',
    progressive: 'search',
    effort: 'fast',
    measure: 'full',
  });

  await setLevel(page, 'Simple');
  await expect(page.getByRole('radio', { name: 'Custom', exact: true })).toBeChecked();
  await setLevel(page, 'Photographer');
  const detail = page.getByRole('slider', { name: 'File size & detail' });
  await expect(detail).toHaveValue('3'); // nearest stop: Balanced (Q87)
  await expect(detail).toHaveAttribute('aria-valuetext', 'Custom (Q88 · 4:2:2)');
  await expect(detail).toHaveAccessibleDescription('Custom (see Expert) Move the slider to choose a stop.');
  // A right-click on the resting slider chooses nothing, nor does a click on the heading.
  await detail.click({ button: 'right' });
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'File size & detail' }).click();
  expect((await storedDoc(page)).settings).toEqual(original);
  await setLevel(page, 'Expert');
  expect((await storedDoc(page)).settings).toEqual(original);

  // Choosing the stop the slider rests on (Enter) applies it.
  await setLevel(page, 'Photographer');
  await detail.focus();
  await page.keyboard.press('Enter');
  // Fast speed: no typical size.
  await expect(detail).toHaveAttribute('aria-valuetext', 'Balanced (recommended), quality 87, 4:4:4');
  expect((await storedDoc(page)).settings).toMatchObject({ quality: 87, chroma: 'auto', effort: 'fast' });
});

test('an old version-1 document with custom settings opens in Expert, unchanged', async ({ page }) => {
  await gotoApp(page);
  const old = {
    quality: 90,
    chroma: 'auto',
    progressive: 'search',
    effort: 'balanced',
    adaptiveQuantization: true,
    color: 'convertToSrgb',
    metadata: {
      icc: true,
      exif: true,
      location: true,
      xmp: false,
      editHistory: false,
      iptc: true,
      dpi: true,
      serialNumbers: false,
    },
    measure: 'full',
    targetSsimulacra2: null,
  };
  await page.evaluate(
    ({ k, old }) =>
      localStorage.setItem(
        k,
        JSON.stringify({
          version: 1,
          settings: old,
          prefs: { workers: 2, existingPolicy: 'keepBoth', recursive: true },
        }),
      ),
    { k: KEY, old },
  );
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Expert' })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('90');
  // Q90 with scan search is on the Q90 stop: the shortcuts show quality and chroma only.
  await expect(stops(page).getByRole('radio', { name: 'Q90' })).toBeChecked();
  // Creator and copyright went wherever EXIF, XMP or IPTC went: still kept.
  await expect(page.getByRole('switch', { name: 'Creator and copyright' })).toBeChecked();
  // People went with XMP, which was off; not Personal library: removed.
  await expect(page.getByRole('switch', { name: 'People (names and face areas)' })).not.toBeChecked();
  // The first save writes version 2 with the same settings (plus those switches).
  await page.getByRole('switch', { name: 'Include subfolders' }).uncheck();
  expect(await storedDoc(page)).toEqual({
    version: 2,
    settings: { ...old, metadata: { ...old.metadata, copyright: true, people: false } },
    prefs: {
      workers: 2,
      existingPolicy: 'keepBoth',
      recursive: false,
      level: 'expert',
      sweetSpot: null,
      sweetSpotPhotos: null,
      inviteDismissed: false,
      editor: 'lightroomClassic',
      desktopNoteDismissed: false,
    },
  });
});

test('a version-1 document with the old defaults opens in Simple, shown as Custom, unchanged', async ({ page }) => {
  await gotoApp(page);
  const old = { quality: 90, chroma: 'auto', progressive: 'standard', effort: 'balanced', adaptiveQuantization: true };
  await page.evaluate(
    ({ k, old }) => localStorage.setItem(k, JSON.stringify({ version: 1, settings: old, prefs: {} })),
    { k: KEY, old },
  );
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Simple' })).toBeChecked();
  const custom = page.getByRole('radio', { name: 'Custom', exact: true });
  await expect(custom).toBeChecked();
  await expect(custom).toHaveAccessibleDescription('Q90 · 4:4:4');
  // Presets stay selectable; then the Custom entry goes away.
  await page
    .locator('.choice')
    .filter({ hasText: /^Balanced/ })
    .click();
  await expect(page.getByRole('radio', { name: /^Balanced/ })).toBeChecked();
  await expect(custom).toHaveCount(0);
  expect((await storedDoc(page)).settings).toMatchObject({ quality: 87, chroma: 'auto' });
});

test('Simple: hidden slow settings are named and can be turned off; brief summary', async ({ page }) => {
  await gotoApp(page);
  await setLevel(page, 'Expert');
  await page.getByRole('switch', { name: /Measure fidelity/ }).check();
  await setLevel(page, 'Simple');
  const note = page.locator('.hidden-note');
  await expect(note).toContainText('Measure fidelity');
  await note.getByRole('button', { name: 'Turn off' }).click();
  await expect(note).toBeHidden();
  await expect(
    page.getByRole('group', { name: 'Settings level' }).getByRole('radio', { name: 'Simple' }),
  ).toBeFocused();
  expect((await storedDoc(page)).settings.measure).toBe('off');

  await writeFolder(page, 'brief', [
    { path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } },
    { path: 'b.tif', tiff: { width: 64, height: 48, seed: 2 } },
  ]);
  await openFolder(page, 'brief');
  await startAndFinish(page);
  await expect(page.locator('.sum-title')).toHaveText('✓ 2 photos converted.');
  await expect(page.locator('.summary')).toContainText('per photo');
  await expect(page.locator('.summary')).toContainText('Full resolution. Originals untouched.');
  await expect(page.locator('.summary')).not.toContainText('of source images became');
  // Simple hides the source size column; Expert shows it and today's summary.
  await expect(page.locator('.files')).toHaveAttribute('data-level', 'simple');
  await expect(page.locator('.th .c-in')).toBeHidden();
  await setLevel(page, 'Expert');
  await expect(page.locator('.th .c-in')).toBeVisible();
  await expect(page.locator('.sum-title')).toHaveText(/^Converted 2 photos/);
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
  await expect(stops(page).getByRole('radio', { name: 'Q90' })).toBeDisabled();
  // The comparisons wait for the batch, and say so; they stay focusable to be heard.
  await expect(sidebarButton(page, 'Find your sweet spot…')).toBeDisabled();
  for (const name of ['Find your sweet spot…', 'Compare side by side…']) {
    await sidebarButton(page, name).focus();
    await expect(sidebarButton(page, name)).toBeFocused();
  }
  await expect(sidebarButton(page, 'Compare side by side…')).toHaveAccessibleDescription(
    'Not available while a batch runs.',
  );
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
  // Available again: the line describes the sweet spot, not the link.
  await expect(sidebarButton(page, 'Compare side by side…')).toHaveAccessibleDescription('');
  await expect(sidebarButton(page, 'Find your sweet spot…')).toHaveAccessibleDescription(
    'Two blind A/B rounds on one of your photos.',
  );
});

test('changing folder options re-plans in place, without flashing the folder picker', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'replan', [
    { path: 'a.tif', tiff: { width: 64, height: 48, seed: 1 } },
    { path: 'a.jpg', text: 'old' },
    { path: 'sub/b.tif', tiff: { width: 64, height: 48, seed: 2 } },
  ]);
  await setLevel(page, 'Photographer');
  await openFolder(page, 'replan');
  const start = page.locator('#start');
  await expect(start).toBeDisabled(); // everything skipped
  // Slow every enumeration down so each re-plan spans many frames, and record
  // whether the plan was marked busy and whether the drop view ever appeared.
  await page.evaluate(() => {
    const w = window as unknown as {
      sawDrop: boolean;
      sawBusy: boolean;
      __pixelparetoTest: { controller: { adapter: { enumerate: (r: boolean) => Promise<unknown> } } };
    };
    const adapter = w.__pixelparetoTest.controller.adapter;
    const enumerate = adapter.enumerate.bind(adapter);
    adapter.enumerate = async (recursive) => {
      await new Promise((r) => setTimeout(r, 300));
      return enumerate(recursive);
    };
    w.sawDrop = false;
    w.sawBusy = false;
    new MutationObserver(() => {
      if (document.querySelector('.phase-empty')) w.sawDrop = true;
      if (document.querySelector('.plan[aria-busy="true"]')) w.sawBusy = true;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy'] });
  });
  const plan = page.locator('.plan');
  const policy = page.getByRole('group', { name: 'Existing JPEGs' });
  const subfolders = page.getByRole('switch', { name: 'Include subfolders' });
  const steps: [() => Promise<void>, string | null][] = [
    [() => policy.getByText('Keep both', { exact: true }).click(), 'Start'],
    [() => policy.getByText('Replace', { exact: true }).click(), 'Replace 1 JPEG and start'],
    [() => policy.getByText('Skip', { exact: true }).click(), null],
    [() => subfolders.check(), 'Start'], // sub/b.tif has no JPEG yet
    [() => subfolders.uncheck(), null],
  ];
  // The click starts the rescan synchronously; wait until its plan is published.
  const planned = () =>
    page.evaluate(() => {
      const t = (
        window as unknown as {
          __pixelparetoTest: {
            controller: { phase: string; planMatches: (p: unknown) => boolean };
            getPrefs: () => unknown;
          };
        }
      ).__pixelparetoTest;
      return t.controller.phase === 'ready' && t.controller.planMatches(t.getPrefs());
    });
  for (const [act, label] of steps) {
    await act();
    await expect.poll(planned).toBe(true);
    await expect(plan).not.toHaveAttribute('aria-busy', 'true');
    if (label) {
      await expect(start).toBeEnabled();
      await expect(start).toHaveText(label);
    } else {
      await expect(start).toBeDisabled();
    }
  }
  const flags = await page.evaluate(() => {
    const w = window as unknown as { sawDrop: boolean; sawBusy: boolean };
    return { sawDrop: w.sawDrop, sawBusy: w.sawBusy };
  });
  expect(flags.sawBusy).toBe(true);
  expect(flags.sawDrop).toBe(false);
});
