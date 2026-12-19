import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { makeTiff } from '../support/tiff';
import {
  gotoApp,
  guardNetwork,
  openFolder,
  setLevel,
  setStoredPrefs,
  sidebarButton,
  startAndFinish,
  writeFolder,
} from './helpers';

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

/**
 * What breaks "one page scroll": an element outside dialogs that scrolls on
 * its own (only the virtualized file list may), and a sidebar that is sticky
 * although it does not fit the viewport (16 px above and below), or not
 * sticky although it does (two columns only); and a page or a segmented
 * label that is wider than its box (reflow).
 */
function layoutProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (el.closest('dialog') || el.classList.contains('tviewport')) continue;
      const s = getComputedStyle(el);
      const y = /auto|scroll/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const x = /auto|scroll/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (x || y) problems.push(`scrolls on its own: ${el.tagName}.${el.className}`);
    }
    if (document.documentElement.scrollWidth > window.innerWidth) {
      problems.push(`page overflows: ${document.documentElement.scrollWidth} in ${window.innerWidth}`);
    }
    for (const f of document.querySelectorAll<HTMLElement>('.seg-face')) {
      if (f.scrollWidth > f.clientWidth) problems.push(`clipped: ${f.textContent} ${f.scrollWidth}/${f.clientWidth}`);
    }
    const side = document.querySelector('.sidebar') as HTMLElement;
    const sticky = getComputedStyle(side).position === 'sticky';
    const fits = side.offsetHeight <= window.innerHeight - 32;
    const columns = window.innerWidth > 900;
    if (sticky !== (fits && columns)) {
      problems.push(`sidebar sticky: ${sticky}, height ${side.offsetHeight} in ${window.innerHeight}`);
    }
    return problems;
  });
}

test('@layout one page scroll: only the file list scrolls on its own; the sidebar sticks only when it fits', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  // Desktop also covers 1280×800 and 4K at 200 % (1920×1080) and 150 % (2560×1440) scaling.
  const sizes =
    info.project.name === 'desktop'
      ? [
          { width: 1280, height: 800 },
          { width: 1440, height: 900 },
          { width: 1920, height: 1080 },
          { width: 2560, height: 1440 },
        ]
      : [page.viewportSize() as { width: number; height: number }];
  const levels = ['Simple', 'Photographer', 'Expert'] as const;
  const check = async (state: string) => {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expect
        .poll(() => layoutProblems(page), { message: `${state} at ${size.width}×${size.height}` })
        .toEqual([]);
    }
  };
  await gotoApp(page);
  // One worker and measurement, so the batch is still running when paused.
  await setStoredPrefs(page, { workers: 1, level: 'simple' }, { measure: 'full' });
  for (const level of levels) {
    await setLevel(page, level);
    await check(`empty, ${level}`);
  }
  // Expert's seven-stop row is the widest: it fits small phones too.
  if (info.project.name === 'narrow') {
    for (const size of [
      { width: 360, height: 740 },
      { width: 320, height: 640 },
    ]) {
      await page.setViewportSize(size);
      await expect.poll(() => layoutProblems(page), { message: `Expert at ${size.width}` }).toEqual([]);
    }
  }

  await writeFolder(
    page,
    'thirty',
    Array.from({ length: 30 }, (_, i) => ({ path: `p${i}.tif`, tiff: { width: 600, height: 400, seed: i } })),
  );
  await openFolder(page, 'thirty');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  for (const level of levels) {
    await setLevel(page, level);
    await check(`ready, ${level}`);
    // The comparison entry sits with the quality choice: visible without scrolling from 1280×800.
    for (const size of sizes.filter((s) => s.width >= 1280 && s.height >= 800)) {
      await page.setViewportSize(size);
      await page.evaluate(() => window.scrollTo(0, 0));
      const box = await sidebarButton(page, 'Find your sweet spot…').boundingBox();
      expect((box?.y ?? Infinity) + (box?.height ?? 0), `${level} at ${size.width}×${size.height}`).toBeLessThanOrEqual(
        size.height,
      );
    }
  }

  // Expert is taller than the viewport: it scrolls with the page, by wheel over it too,
  // and keyboard focus is never out of view.
  const first = sizes[0] as { width: number; height: number };
  await page.setViewportSize(first);
  await page.evaluate(() => window.scrollTo(0, 0));
  const sidebar = page.getByRole('complementary', { name: 'Settings' });
  await expect(sidebar).not.toHaveClass(/is-sticky/);
  if (first.width > 900) {
    const box = (await sidebar.boundingBox()) as { x: number; y: number; width: number };
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  }
  await page.getByRole('group', { name: 'Settings level' }).getByRole('radio', { name: 'Expert' }).focus();
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('Tab');
    const r = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const b = el.getBoundingClientRect();
      return { el: `${el.tagName} ${el.textContent?.slice(0, 30)}`, top: b.top, bottom: b.bottom, h: innerHeight };
    });
    if (!r.el.startsWith('BODY')) expect(r.top >= -1 && r.bottom <= r.h + 1, JSON.stringify(r)).toBe(true);
  }

  await setLevel(page, 'Simple');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'paused');
  await check('paused');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'finished', { timeout: 90_000 });
  await check('finished');
});

test('a sidebar coming loose stays in place: the clicked level switch is not moved away', async ({ page }) => {
  await gotoApp(page);
  await setStoredPrefs(page, { level: 'simple' });
  await writeFolder(
    page,
    'thirty',
    Array.from({ length: 30 }, (_, i) => ({ path: `p${i}.tif`, tiff: { width: 60, height: 40, seed: i } })),
  );
  await openFolder(page, 'thirty');
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  // About 100 px of room either way (macOS fonts: Simple 830, Photographer 1050 px tall),
  // so other fonts cannot flip it: Simple sticks, Photographer and Expert do not fit,
  // and Expert is also taller than the main column.
  await page.setViewportSize({ width: 1440, height: 960 });
  const sidebar = page.getByRole('complementary', { name: 'Settings' });
  const levels = page.getByRole('group', { name: 'Settings level' });
  for (const [index, level] of [
    [1, 'Photographer'],
    [2, 'Expert'],
  ] as const) {
    await setLevel(page, 'Simple');
    await expect(sidebar).toHaveClass(/is-sticky/);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    const y = (await levels.boundingBox())?.y as number;
    expect(y).toBeLessThan(960);
    // As Safari and Firefox on macOS click: no focus on the radio.
    await page.evaluate((i) => {
      (document.activeElement as HTMLElement | null)?.blur();
      (document.querySelectorAll<HTMLInputElement>('.level-switch input[type="radio"]')[i] as HTMLInputElement).click();
    }, index);
    await expect(levels.getByRole('radio', { name: level })).toBeChecked();
    await expect(sidebar).not.toHaveClass(/is-sticky/);
    await expect(levels.getByRole('radio', { name: level })).not.toBeFocused();
    await expect(levels).toBeInViewport({ ratio: 1 });
    expect(Math.abs(((await levels.boundingBox())?.y as number) - y), level).toBeLessThanOrEqual(1);
  }
});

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
    'Export full-resolution, 16-bit RGB TIFF, preferably sRGB, with all metadata; by default, PixelPareto removes GPS, serial numbers, edit history and face tags itself.',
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
  // Settings are named where the current level shows them.
  await expect(dlg).toContainText('Convert to sRGB under Color in Photographer');
  await expect(dlg).toContainText(
    'By default, PixelPareto removes names of people and face areas tagged in your editor; to keep them, turn on People (names and face areas) under Metadata in Expert.',
  );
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
