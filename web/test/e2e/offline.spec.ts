import { expect, type Page, test } from '@playwright/test';
import type { BatchController } from '../../src/batch/controller';
import { gotoApp, inspectJpeg, openFolder, startAndFinish, writeFolder } from './helpers';

async function controlledApp(page: Page) {
  await gotoApp(page);
  const controlled = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    return !!navigator.serviceWorker.controller;
  });
  if (!controlled) await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
}

test('restarts offline, serves the manifest and preset, and converts a TIFF with WASM', async ({ page, context }) => {
  await controlledApp(page);
  await context.setOffline(true);
  const response = await page.reload();
  expect(response?.fromServiceWorker()).toBe(true);
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await expect(page.locator('.engine')).toContainText('zenjpeg');
  await expect(page.locator('.engine')).toContainText('SIMD');

  const link = page.locator('link[rel="manifest"]');
  await expect(link).toHaveAttribute('href', './manifest.webmanifest');
  const manifest = await link.evaluate(async (el: HTMLLinkElement) => (await fetch(el.href)).json());
  expect(manifest).toMatchObject({ name: 'PixelPareto', start_url: './', scope: './', display: 'standalone' });

  const preset = page.locator('a.preset-download');
  await expect(preset).toBeVisible();
  const download = await preset.evaluate(async (el: HTMLAnchorElement) => {
    const result = await fetch(el.href);
    return { status: result.status, text: await result.text() };
  });
  expect(download.status).toBe(200);
  expect(download.text).toContain('type = "Export"');

  await writeFolder(page, 'offline', [{ path: 'image.tif', tiff: { width: 80, height: 60, seed: 1 } }]);
  await openFolder(page, 'offline');
  await startAndFinish(page);
  expect(await inspectJpeg(page, 'offline', 'image.jpg')).toEqual({ soi: true, eoi: true, width: 80, height: 60 });
});

test('a waiting update stays out of a batch and reloads only on request', async ({ page }) => {
  await controlledApp(page);
  const update = page.getByRole('button', { name: 'Reload to update' });
  await expect(update).toBeHidden();
  // A distinct script URL installs a replacement in this context only.
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('./sw.js?update', { scope: './' });
  });
  await expect(page.getByRole('status').filter({ has: update })).toContainText('A new version of PixelPareto');
  await writeFolder(page, 'update', [{ path: 'one.tif', tiff: { width: 80, height: 60, seed: 2 } }]);
  await openFolder(page, 'update');
  // Observe even the synchronous starting phase, without racing a fast conversion.
  await update.evaluate((button) => {
    const { controller } = (window as unknown as { __pixelparetoTest: { controller: BatchController } })
      .__pixelparetoTest;
    controller.subscribe(() => {
      if (controller.isBusy && button.isConnected) button.dataset.interrupted = 'true';
    });
  });
  await startAndFinish(page);
  await expect(update).toBeVisible();
  await expect(update).not.toHaveAttribute('data-interrupted', 'true');
  await Promise.all([page.waitForEvent('load'), update.press('Enter')]);
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'empty');
});
