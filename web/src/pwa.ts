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
    footer.append(h('p', null, 'Works offline after the first visit. Install it from the browser’s address bar.'));
  });

  const button = h('button', { type: 'button', class: 'btn btn-small' }, 'Reload to update');
  const notice = h('div', { class: 'banner', role: 'status' }, 'A new version of PixelPareto is available. ', button);
  let requested = false;
  let reloadPending = false;

  function sync() {
    if (batch.isBusy || requested || !registration.waiting || !navigator.serviceWorker.controller) {
      notice.remove();
    } else if (!notice.isConnected) {
      banners.append(notice);
    }

    // A batch can start between the click and controllerchange.
    if (reloadPending && !batch.isBusy) {
      reloadPending = false;
      window.location.reload();
    }
  }

  button.addEventListener('click', () => {
    if (batch.isBusy || requested || !registration.waiting) return;
    registration.waiting.postMessage({ type: 'skipWaiting' });
    requested = true;
    sync();
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Ignore the initial claim and updates accepted in another tab.
    if (requested) {
      requested = false;
      reloadPending = true;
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
