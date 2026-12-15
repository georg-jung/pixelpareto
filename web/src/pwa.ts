/**
 * Service worker registration and the update notice.
 *
 * A new version installs in the background and waits. The notice offers it
 * only while no batch runs; accepting it activates the new worker and
 * reloads this tab. The page never reloads on its own once a batch has
 * started or finished: results and pending downloads stay until the user
 * reloads. A tab whose worker was replaced from another tab shows a plain
 * "reload" notice instead of running on silently.
 */

import type { BatchController } from './batch/controller';
import { h } from './ui/dom';

export async function registerPwa(batch: BatchController, banners: HTMLElement, footer: HTMLElement): Promise<void> {
  if (import.meta.env.DEV || !window.isSecureContext || !('serviceWorker' in navigator)) return;

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
  } catch {
    // Registration can be blocked by browser policy. Conversion still works.
    return;
  }

  void navigator.serviceWorker.ready.then(() => {
    const installed = window.matchMedia('(display-mode: standalone)').matches;
    footer.append(
      h(
        'p',
        null,
        installed
          ? 'Installed: works offline.'
          : 'Works offline after the first visit. Install it from the browser’s address bar.',
      ),
    );
  });

  const button = h('button', { type: 'button', class: 'btn btn-small' }, 'Reload to update');
  const text = h('span', null, 'A new version of PixelPareto is available. ');
  const notice = h('div', { class: 'banner', role: 'status' }, text, button);
  // The page had a controller before: a later controllerchange is an update.
  let controlled = !!navigator.serviceWorker.controller;
  let requested = false; // this tab asked the waiting worker to activate
  let stale = false; // this tab runs an older version than its worker

  function sync() {
    const offer = stale || (!requested && !!registration.waiting && controlled);
    if (batch.isBusy || !offer) {
      notice.remove();
    } else {
      text.textContent = stale
        ? 'PixelPareto was updated. Reload to use the new version. '
        : 'A new version of PixelPareto is available. ';
      if (!notice.isConnected) banners.append(notice);
    }
  }

  button.addEventListener('click', () => {
    if (batch.isBusy) return;
    if (stale) {
      window.location.reload();
      return;
    }
    const waiting = registration.waiting;
    if (requested || !waiting) return;
    requested = true;
    // If the worker is discarded instead of activating (superseded by a newer
    // one, or failed), offer again rather than staying stuck.
    waiting.addEventListener('statechange', () => {
      if (waiting.state === 'redundant' && requested) {
        requested = false;
        sync();
      }
    });
    try {
      waiting.postMessage({ type: 'skipWaiting' });
    } catch {
      requested = false;
    }
    sync();
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!controlled) {
      // First control of this page (initial claim): nothing changed for it.
      controlled = true;
    } else if (requested && !batch.isBusy) {
      window.location.reload();
      return;
    } else {
      // Updated from another tab, or a batch started meanwhile: never reload
      // on our own; say so and let the user reload when convenient.
      requested = false;
      stale = true;
    }
    sync();
  });
  batch.subscribe(sync);

  function watchInstall() {
    registration.installing?.addEventListener('statechange', sync);
    sync();
  }
  registration.addEventListener('updatefound', watchInstall);
  watchInstall(); // An update may already be installing or waiting.
}
