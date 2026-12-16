import { readFile } from 'node:fs/promises';
import { type APIRequestContext, expect, type Page, type Route, test } from '@playwright/test';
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

/** The service worker as built: its source and the VERSION the build prepended. */
async function builtWorker(request: APIRequestContext): Promise<{ source: string; version: string }> {
  const response = await request.get('./sw.js');
  expect(response.ok()).toBe(true);
  const source = await response.text();
  const version = /^const VERSION = "([0-9a-f]+)";/.exec(source)?.[1];
  if (!version) throw new Error('sw.js does not start with the VERSION header');
  return { source, version };
}

/** The worker's cache names in this scope (prefix as in sw.js). */
function workerCaches(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const { scope } = await navigator.serviceWorker.ready;
    const prefix = `pixelpareto:${encodeURIComponent(scope)}:`;
    return (await caches.keys()).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  });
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

  // The real link: fetched through the worker and saved from a blob URL
  // (the plain-URL fallback cannot download while offline).
  const preset = page.getByRole('link', { name: 'Download export preset' });
  await expect(preset).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), preset.click()]);
  expect(download.url()).toMatch(/^blob:/);
  expect(download.suggestedFilename()).toBe('PixelPareto 16-bit TIFF.lrtemplate');
  expect(await download.failure()).toBeNull();
  const text = await readFile(await download.path(), 'utf8');
  expect(text).toContain('type = "Export"');
  expect(text).toContain('format = "TIFF"');

  await writeFolder(page, 'offline', [{ path: 'image.tif', tiff: { width: 80, height: 60, seed: 1 } }]);
  await openFolder(page, 'offline');
  await startAndFinish(page);
  expect(await inspectJpeg(page, 'offline', 'image.jpg')).toEqual({ soi: true, eoi: true, width: 80, height: 60 });
});

test('a waiting update stays out of a batch and reloads only on request', async ({ page, context, request }) => {
  // Chromium fetches update checks of a worker script in the browser
  // process, beyond Playwright's routing; only the first registration's
  // script fetch can be intercepted. So the context first installs a
  // "previous" release (the built worker with another VERSION, same
  // precache list and hashes), and the real sw.js is the update.
  const { version } = await builtWorker(request);
  const previous = `previous-${version}`;
  await context.route(
    '**/sw.js',
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(`const VERSION = "${version}";`, `const VERSION = "${previous}";`);
      expect(body).toContain(previous);
      await route.fulfill({ response, body });
    },
    { times: 1 },
  );
  // Hold the update's installation (its precache fetch of one file; the
  // first install's fetch passes) to observe the page while it installs.
  // A navigation may start the update check as well as update() below.
  let workerFetches = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let installing!: () => void;
  const held = new Promise<void>((resolve) => {
    installing = resolve;
  });
  await context.route('**/favicon.svg', async (route: Route) => {
    if (route.request().serviceWorker() && ++workerFetches > 1) {
      installing();
      await released;
    }
    await route.continue();
  });

  await controlledApp(page);
  expect(await workerCaches(page)).toEqual([previous]);
  const update = page.getByRole('button', { name: 'Reload to update' });
  await expect(update).toBeHidden();

  await page.evaluate(async () => {
    void (await navigator.serviceWorker.ready).update();
  });

  // (a) Installing: no notice yet. Installed and waiting: the notice.
  await held;
  expect(
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return { installing: !!registration.installing, waiting: !!registration.waiting };
    }),
  ).toEqual({ installing: true, waiting: false });
  await expect(update).toBeHidden();
  release();
  await expect(page.getByRole('status').filter({ has: update })).toContainText('A new version of PixelPareto');
  expect(await workerCaches(page)).toEqual([previous, version]);

  // (b) A batch hides the notice and nothing reloads.
  let loads = 0;
  page.on('load', () => loads++);
  await writeFolder(page, 'update', [{ path: 'one.tif', tiff: { width: 80, height: 60, seed: 2 } }]);
  await openFolder(page, 'update');
  // Observe even the synchronous starting phase, without racing a fast conversion.
  await update.evaluate((button) => {
    const { controller } = (window as unknown as { __pixelparetoTest: { controller: BatchController } })
      .__pixelparetoTest;
    controller.subscribe(() => {
      if (!controller.isBusy) return;
      button.dataset.sawBusy = 'true';
      if (button.isConnected) button.dataset.interrupted = 'true';
    });
  });
  await startAndFinish(page);
  await expect(update).toBeVisible();
  await expect(update).toHaveAttribute('data-saw-busy', 'true');
  await expect(update).not.toHaveAttribute('data-interrupted', 'true');
  expect(loads).toBe(0);
  expect(
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return registration.waiting?.state ?? null;
    }),
  ).toBe('installed');

  // (c) The button activates the new version, which drops the old cache.
  // (d) The page reloads once and works.
  await Promise.all([page.waitForEvent('load'), update.click()]);
  await expect(page.locator('body')).toHaveAttribute('data-engine', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-phase', 'empty');
  expect(
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return {
        controlled: !!navigator.serviceWorker.controller,
        waiting: !!registration.waiting,
        installing: !!registration.installing,
      };
    }),
  ).toEqual({ controlled: true, waiting: false, installing: false });
  expect(await workerCaches(page)).toEqual([version]);
  await expect(update).toBeHidden();
  await writeFolder(page, 'after', [{ path: 'two.tif', tiff: { width: 80, height: 60, seed: 3 } }]);
  await openFolder(page, 'after');
  await startAndFinish(page);
  expect(await inspectJpeg(page, 'after', 'two.jpg')).toEqual({ soi: true, eoi: true, width: 80, height: 60 });
  expect(loads).toBe(1);
});

test('nested paths under the scope are not answered with the app shell', async ({ page, context }) => {
  await controlledApp(page);
  // Online, the server answers (vite preview falls back to index.html).
  const online = await page.goto('./nested/');
  expect(online?.fromServiceWorker()).toBe(false);
  // Offline, nothing answers: the worker did not take the navigation.
  await context.setOffline(true);
  await expect(page.goto('./nested/')).rejects.toThrow(/net::ERR_INTERNET_DISCONNECTED/);
});

test('the license list opens offline as itself, also with a query', async ({ page, context, request }) => {
  const { source } = await builtWorker(request);
  test.skip(
    !source.includes('"./third-party-licenses.html"'),
    'This build has no third-party-licenses.html (web/public/third-party-licenses.html is generated by ' +
      '`make licenses`; without it __HAS_LICENSES__ is false and the file is not shipped or precached).',
  );
  await controlledApp(page);
  await context.setOffline(true);
  const response = await page.goto('./third-party-licenses.html?x=1');
  expect(response?.fromServiceWorker()).toBe(true);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle('Third-party licenses · PixelPareto');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Third-party licenses');
  await expect(page.locator('body')).not.toHaveAttribute('data-engine');
});
