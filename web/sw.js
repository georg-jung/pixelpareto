// The Vite build prepends VERSION and PRECACHE. Cache storage is shared
// across an origin, including unrelated installations under other paths.
const scope = self.registration.scope;
const prefix = `pixelpareto:${scope}:`;
const cacheName = prefix + VERSION;
const assets = new Set(PRECACHE.map((path) => new URL(path, scope).href));
const index = new URL('./index.html', scope).href;

self.addEventListener('install', (event) => {
  // Bypass stale HTTP cache entries for unversioned assets like index.html.
  const requests = Array.from(assets, (url) => new Request(url, { cache: 'reload', mode: 'same-origin' }));
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(requests)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const old = (await caches.keys()).filter((key) => key.startsWith(prefix) && key !== cacheName);
      await Promise.all(old.map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  // Direct links to precached documents (the license list) must still open
  // those documents. All app navigations, including ./, use the shell.
  let url = request.url;
  if (!assets.has(url)) {
    if (request.mode !== 'navigate') return;
    url = index;
  }
  event.respondWith(caches.match(url, { cacheName }).then((response) => response ?? fetch(request)));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'skipWaiting') event.waitUntil(self.skipWaiting());
});
