/**
 * The comparison view with the real WASM encoder: original vs. JPEG, live
 * settings, pan/zoom/split, difference, color management, Apply to batch,
 * keyboard and accessibility, and that it never writes to the folder.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  gotoApp,
  guardNetwork,
  hashFile,
  listFolder,
  openFolder,
  setLevel,
  sidebarButton,
  startAndFinish,
  withoutRelaxedSimd,
  writeFolder,
} from './helpers';

async function seriousViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

interface CanvasInfo {
  hidden: boolean;
  w: number;
  h: number;
  /** Mean of the RGB channels. */
  mean: number;
  transform: string;
}

/** Size, visibility and mean value of one canvas of the open comparison. */
function canvas(page: Page, layer: 'source' | 'jpeg' | 'difference', kind: 'ov' | 'det'): Promise<CanvasInfo> {
  return page.evaluate(
    ({ layer, kind }) => {
      const c = document.querySelector<HTMLCanvasElement>(`dialog .cmp-layer[data-layer="${layer}"] .cmp-${kind}`);
      if (!c) throw new Error('no canvas');
      const hidden = Boolean(c.hidden) || Boolean((c.parentElement as HTMLElement).hidden);
      let sum = 0;
      if (c.width > 0 && c.height > 0) {
        const d = (c.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, c.width, c.height).data;
        for (let i = 0; i < d.length; i += 4) sum += (d[i] as number) + (d[i + 1] as number) + (d[i + 2] as number);
        sum /= (d.length / 4) * 3;
      }
      return { hidden, w: c.width, h: c.height, mean: sum, transform: c.style.transform };
    },
    { layer, kind },
  );
}

/** All RGBA pixels of a canvas (small images only). */
function pixels(page: Page, layer: 'source' | 'jpeg', kind: 'ov' | 'det'): Promise<number[]> {
  return page.evaluate(
    ({ layer, kind }) => {
      const c = document.querySelector<HTMLCanvasElement>(`dialog .cmp-layer[data-layer="${layer}"] .cmp-${kind}`);
      if (!c || c.width === 0) return [];
      return [...(c.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, c.width, c.height).data];
    },
    { layer, kind },
  );
}

async function ready(dlg: Locator, encoded?: RegExp): Promise<void> {
  if (encoded) await expect(dlg.locator('[data-result="encoded"]')).toHaveText(encoded, { timeout: 30_000 });
  await expect(dlg).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
}

/** Wait until a layer's overview is drawn (renders follow the encode). */
async function drawn(page: Page, layer: 'source' | 'jpeg' | 'difference', kind: 'ov' | 'det' = 'ov') {
  await expect
    .poll(async () => {
      const c = await canvas(page, layer, kind);
      return !c.hidden && c.w > 0;
    })
    .toBe(true);
}

test('compares original and JPEG, re-encodes live, applies to the batch and never writes', async ({
  page,
  baseURL,
}) => {
  const foreign = guardNetwork(page, baseURL as string);
  await gotoApp(page);
  await setLevel(page, 'Expert');
  await writeFolder(page, 'cmp', [
    { path: 'a.tif', tiff: { width: 480, height: 320, seed: 1 } },
    { path: 'b.tif', tiff: { width: 200, height: 150, seed: 2, bits: 8 } },
  ]);
  await openFolder(page, 'cmp');
  const before = await listFolder(page, 'cmp');
  const hash = await hashFile(page, 'cmp', 'a.tif');

  await sidebarButton(page, 'Compare side by side…').click();
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await expect(dlg).toBeVisible();
  await ready(dlg, /^Q87 /);
  await drawn(page, 'source');
  await drawn(page, 'jpeg');
  const q90 = Number(await dlg.getAttribute('data-bytes'));
  expect(q90).toBeGreaterThan(1000);
  await expect(dlg.locator('[data-result="size"]')).not.toHaveText('—');
  await expect(dlg.locator('[data-result="ssimulacra2"]')).toHaveText(/^\d+\.\d\d$/);
  await expect(dlg.locator('[data-result="psnr"]')).toHaveText(/dB$/);
  await expect(dlg.locator('[data-result="source"]')).toContainText('480 × 320 · 16-bit');
  // The original and the JPEG show the same picture.
  const src = await canvas(page, 'source', 'ov');
  const jpg = await canvas(page, 'jpeg', 'ov');
  expect([jpg.w, jpg.h]).toEqual([src.w, src.h]);
  expect(Math.abs(src.mean - jpg.mean)).toBeLessThan(3);
  expect(src.mean).toBeGreaterThan(20);

  // Live settings: lower quality → smaller file, lower score.
  const ssim90 = Number(await dlg.locator('[data-result="ssimulacra2"]').textContent());
  await dlg.getByRole('slider', { name: 'Quality', exact: true }).fill('40');
  await ready(dlg, /^Q40 · 4:2:0/);
  const q40 = Number(await dlg.getAttribute('data-bytes'));
  expect(q40).toBeLessThan(q90);
  await expect(dlg.locator('[data-result="ssimulacra2"]')).not.toHaveText('measuring…');
  expect(Number(await dlg.locator('[data-result="ssimulacra2"]').textContent())).toBeLessThan(ssim90);
  await dlg.getByLabel('Progressive').selectOption('sequential');
  await ready(dlg, /^Q40 · 4:2:0 · sequential/);
  const chosen = Number(await dlg.getAttribute('data-bytes'));
  expect(chosen).not.toBe(q40);

  // Difference view, amplified.
  const stage = dlg.getByRole('group', { name: /Original and JPEG/ });
  await stage.focus();
  await page.keyboard.press('d');
  await expect(stage).toHaveAttribute('data-mode', 'difference');
  await drawn(page, 'difference');
  const d8 = await canvas(page, 'difference', 'ov');
  expect(d8.mean).toBeGreaterThan(0);
  await dlg.getByLabel('Amplify').selectOption('32');
  await expect.poll(async () => (await canvas(page, 'difference', 'ov')).mean).toBeGreaterThan(d8.mean * 2);

  // 100%: a 1:1 crop on top of the overview.
  await page.keyboard.press('s');
  await page.keyboard.press('1');
  await expect(stage).toHaveAttribute('data-zoom', '1');
  await drawn(page, 'source', 'det');
  await drawn(page, 'jpeg', 'det');
  const det = await canvas(page, 'source', 'det');
  expect(det.w).toBeLessThanOrEqual(480);
  expect((await canvas(page, 'jpeg', 'det')).transform).toBe(det.transform);

  // Nothing was written by the comparison.
  expect(await listFolder(page, 'cmp')).toEqual(before);

  // Apply to batch: the settings panel takes the choices, the batch writes the same file.
  await dlg.getByRole('button', { name: 'Apply to batch' }).click();
  await expect(dlg).toBeHidden();
  await expect(page.getByRole('spinbutton', { name: 'Quality value' })).toHaveValue('40');
  await expect(page.locator('.notice')).toContainText('Settings from the comparison applied');
  await expect(page.locator('.settings-line')).toContainText('Q40');
  await startAndFinish(page);
  const after = await listFolder(page, 'cmp');
  // Byte for byte the size the comparison reported for these settings.
  expect(after.find((e) => e.path === 'a.jpg')?.size).toBe(chosen);
  expect(await hashFile(page, 'cmp', 'a.tif')).toBe(hash);
  expect(foreign).toEqual([]);
});

test('Photographer: Compare side by side opens the comparison; preset buttons flip between presets', async ({
  page,
}) => {
  await gotoApp(page);
  await setLevel(page, 'Photographer');
  await writeFolder(page, 'presets', [{ path: 'p.tif', tiff: { width: 160, height: 120, seed: 3 } }]);
  await openFolder(page, 'presets');
  await expect(sidebarButton(page, 'Compare side by side…')).toBeEnabled();
  // The split starts in the middle at the dialog's first layout, before any resize.
  const [half, split] = await page.evaluate(() => {
    const open = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Compare side by side…');
    open?.click();
    const stage = document.querySelector('dialog .cmp-stage') as HTMLElement;
    return [
      Math.round(stage.clientWidth / 2),
      (document.querySelector('dialog .cmp-split') as HTMLElement).style.transform,
    ];
  });
  expect(half).toBeGreaterThan(100);
  expect(split).toBe(`translateX(${half}px)`);
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await ready(dlg, /^Q87 · 4:4:4/);
  const presets = dlg.getByRole('group', { name: 'Presets' });
  await expect(presets.getByRole('button', { name: 'Balanced' })).toHaveAttribute('aria-pressed', 'true');
  await presets.getByRole('button', { name: 'Smaller files' }).click();
  await ready(dlg, /^Q78 · 4:2:0/);
  await expect(presets.getByRole('button', { name: 'Smaller files' })).toHaveAttribute('aria-pressed', 'true');
  await presets.getByRole('button', { name: 'Extra detail' }).click();
  await ready(dlg, /^Q95 · 4:4:4/);
  await dlg.getByRole('button', { name: 'Apply to batch' }).click();
  await expect(dlg).toBeHidden();
  await expect(page.getByRole('slider', { name: 'File size & detail' })).toHaveAttribute(
    'aria-valuetext',
    /^Extra detail, quality 95/,
  );
});

test('opens the photo of a file row, switches photos, and closes without writing', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'rows', [
    { path: 'one.tif', tiff: { width: 96, height: 64, seed: 1 } },
    { path: 'two.tif', tiff: { width: 64, height: 96, seed: 2, channels: 1 } },
  ]);
  await openFolder(page, 'rows');
  const before = await listFolder(page, 'rows');
  await page.getByRole('button', { name: /two\.tif ?, Queued/ }).click();
  await page.getByRole('button', { name: 'Compare original and JPEG…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await ready(dlg);
  await expect(dlg.getByLabel('Photo')).toHaveValue('1');
  await expect(dlg.locator('[data-result="source"]')).toContainText('64 × 96');
  await expect(dlg.locator('[data-result="encoded"]')).toContainText('gray');

  await dlg.getByLabel('Photo').selectOption({ label: 'one.tif' });
  await expect(dlg.locator('[data-result="source"]')).toContainText('96 × 64');
  await ready(dlg);
  await drawn(page, 'jpeg');

  await dlg.getByRole('button', { name: 'Close' }).click();
  await expect(dlg).toBeHidden();
  expect(await listFolder(page, 'rows')).toEqual(before);
  // The batch settings are unchanged by merely comparing.
  await expect(page.locator('.settings-line')).toContainText('Balanced · Q87');
});

test('a wide-gamut source is shown color-managed, the same as its sRGB conversion', async ({ page }) => {
  const fixture = readFileSync(
    fileURLToPath(new URL('../../../crates/pixelpareto-core/tests/fixtures/metadata/lr-le.tif', import.meta.url)),
  );
  await gotoApp(page);
  await writeFolder(page, 'wide', [{ path: 'lr.tif', base64: fixture.toString('base64') }]);
  await openFolder(page, 'wide');
  await setLevel(page, 'Photographer');
  await sidebarButton(page, 'Compare side by side…').click();
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await ready(dlg);
  await expect(dlg.locator('[data-result="source"]')).toContainText('ProPhoto RGB');
  await expect(dlg.locator('[data-result="source"]')).toContainText('shown converted to sRGB');
  await drawn(page, 'source');
  const kept = await pixels(page, 'source', 'ov');

  await dlg.getByLabel('Color').selectOption('convertToSrgb');
  await ready(dlg, /sRGB$/);
  await expect(dlg.locator('[data-result="source"]')).not.toContainText('shown converted');
  await expect.poll(async () => (await pixels(page, 'source', 'ov')).length).toBe(kept.length);
  // Converted by the pipeline or for display only: the same picture on screen.
  const converted = await pixels(page, 'source', 'ov');
  const maxDiff = kept.reduce((m, v, i) => Math.max(m, Math.abs(v - (converted[i] as number))), 0);
  expect(maxDiff).toBeLessThanOrEqual(1);
});

test('views switch and draw while the slow measurement runs', async ({ page }) => {
  // The plain SIMD128 build (Safari's) measures SSIMULACRA2 at about 2 s per
  // megapixel: measuring this photo takes several seconds, drawing a view a
  // fraction of one. (The relaxed-SIMD build could finish before the checks.)
  await withoutRelaxedSimd(page);
  await gotoApp(page);
  await writeFolder(page, 'slow', [{ path: 's.tif', tiff: { width: 2400, height: 1800, seed: 6 } }]);
  await openFolder(page, 'slow');
  await setLevel(page, 'Photographer');
  await sidebarButton(page, 'Compare side by side…').click();
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await expect(dlg).toHaveAttribute('data-state', 'measuring', { timeout: 30_000 });
  const stage = dlg.getByRole('group', { name: /Original and JPEG/ });
  await stage.focus();
  for (const [key, layer] of [
    ['d', 'difference'],
    ['j', 'jpeg'],
    ['o', 'source'],
  ] as const) {
    await page.keyboard.press(key);
    await drawn(page, layer);
  }
  await page.keyboard.press('1');
  await drawn(page, 'source', 'det');
  // Pan beyond the crop's margin: a new crop is drawn too.
  const rect = () => page.locator('dialog .cmp-layer[data-layer="source"] .cmp-det').getAttribute('data-rect');
  const first = await rect();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(rect).not.toBe(first);
  // All of that happened before the measurement finished.
  await expect(dlg).toHaveAttribute('data-state', 'measuring');
  await ready(dlg);
});

/** Press a view key on the stage; is `layer`'s canvas drawn and shown in that same frame? */
function flipShows(page: Page, key: string, layer: 'source' | 'jpeg', kind: 'ov' | 'det'): Promise<boolean> {
  return page.evaluate(
    ({ key, layer, kind }) => {
      const stage = document.querySelector('dialog .cmp-stage') as HTMLElement;
      stage.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      const c = document.querySelector(`dialog .cmp-layer[data-layer="${layer}"] .cmp-${kind}`) as HTMLCanvasElement;
      return !c.hidden && !(c.parentElement as HTMLElement).hidden && c.width > 0;
    },
    { key, layer, kind },
  );
}

/** A canvas holds pixels, shown or not. */
async function rendered(page: Page, layer: 'source' | 'jpeg', kind: 'ov' | 'det') {
  await expect.poll(() => canvas(page, layer, kind).then((c) => c.w > 0)).toBe(true);
}

test('flipping between original and JPEG shows the other image at once, also at 100%', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'flip', [{ path: 'f.tif', tiff: { width: 1400, height: 1000, seed: 7 } }]);
  await openFolder(page, 'flip');
  await setLevel(page, 'Photographer');
  await sidebarButton(page, 'Compare side by side…').click();
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await ready(dlg);
  await rendered(page, 'source', 'ov');
  await rendered(page, 'jpeg', 'ov');
  expect(await flipShows(page, 'o', 'source', 'ov')).toBe(true);
  expect(await flipShows(page, 'j', 'jpeg', 'ov')).toBe(true);
  // At 100% the hidden one keeps a sharp crop too.
  await dlg.getByRole('group', { name: /Original and JPEG/ }).focus();
  await page.keyboard.press('1');
  await rendered(page, 'jpeg', 'det');
  await rendered(page, 'source', 'det');
  expect(await flipShows(page, 'o', 'source', 'det')).toBe(true);
  expect(await flipShows(page, 'j', 'jpeg', 'det')).toBe(true);
});

test('@layout comparison: keyboard control and no serious axe violations', async ({ page }) => {
  await gotoApp(page);
  await writeFolder(page, 'kbc', [{ path: 'k.tif', tiff: { width: 1400, height: 1000, seed: 4 } }]);
  await openFolder(page, 'kbc');
  await setLevel(page, 'Expert');
  const open = sidebarButton(page, 'Compare side by side…');
  await open.focus();
  await page.keyboard.press('Enter');
  const dlg = page.getByRole('dialog', { name: 'Compare' });
  await expect(dlg).toBeVisible();
  await ready(dlg);
  await drawn(page, 'jpeg');
  expect(await seriousViolations(page)).toEqual([]);
  const { sw, w } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(sw).toBeLessThanOrEqual(w);
  // The image area never covers the controls (side by side, or stacked on phones).
  const boxes = await page.evaluate(() => {
    const r = (s: string) => (document.querySelector(`dialog ${s}`) as HTMLElement).getBoundingClientRect();
    const [stage, side] = [r('.cmp-stage'), r('.cmp-side')];
    return { stageRight: stage.right, stageBottom: stage.bottom, sideLeft: side.left, sideTop: side.top };
  });
  expect(boxes.stageRight <= boxes.sideLeft || boxes.stageBottom <= boxes.sideTop).toBe(true);

  // Zoom and pan with the keyboard; both sides move together.
  const stage = dlg.getByRole('group', { name: /Original and JPEG/ });
  await stage.focus();
  await page.keyboard.press('2');
  await expect(stage).toHaveAttribute('data-zoom', '2');
  const t0 = (await canvas(page, 'source', 'ov')).transform;
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const t1 = (await canvas(page, 'source', 'ov')).transform;
  expect(t1).not.toBe(t0);
  expect((await canvas(page, 'jpeg', 'ov')).transform).toBe(t1);
  await page.keyboard.press('f');
  await expect(stage).toHaveAttribute('data-zoom', 'fit');

  // The split handle is a slider.
  const split = dlg.getByRole('slider', { name: 'Split between original and JPEG' });
  await split.focus();
  await expect(split).toHaveAttribute('aria-valuenow', '50');
  await page.keyboard.press('ArrowLeft');
  await expect(split).toHaveAttribute('aria-valuenow', '48');
  await page.keyboard.press('End');
  await expect(split).toHaveAttribute('aria-valuenow', '100');

  // Modes by key; the difference view passes axe too.
  await stage.focus();
  await page.keyboard.press('d');
  await expect(stage).toHaveAttribute('data-mode', 'difference');
  await expect(dlg.getByLabel('Amplify')).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);

  // Esc closes and focus returns to the button that opened it.
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(open).toBeFocused();
});
