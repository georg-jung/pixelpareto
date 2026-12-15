// PixelPareto service worker. The Vite build prepends VERSION and PRECACHE
// ([url relative to the scope, SHA-256 hex] for every shipped file).
//
// Same-origin GETs of shipped files are served from the cache of this
// version, falling back to the network. Nothing else is touched: user files
// never go through fetch.

const scope = self.registration.scope;
// Encoded so that one installation's prefix is never a prefix of another's
// (e.g. scopes /app/ and /app/:other/ on the same origin).
const prefix = `pixelpareto:${encodeURIComponent(scope)}:`;
const cacheName = prefix + VERSION;
const hashes = new Map(PRECACHE.map(([path, sha]) => [new URL(path, scope).href, sha]));
const index = new URL('./index.html', scope).href;

function strip(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

async function sha256(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Fetch, verify and cache one file. A redirected response (e.g. a host that
// redirects /index.html to /) must not be cached as is: answering a
// navigation with it is a network error. A file whose bytes do not match
// this build (a deployment in progress) fails the whole install, so the
// previous version stays in charge.
async function precache(cache, url, expected) {
  const response = await fetch(new Request(url, { cache: 'reload', mode: 'same-origin', redirect: 'follow' }));
  if (!response.ok) throw new Error(`precache ${url}: HTTP ${response.status}`);
  const body = await response.arrayBuffer();
  const actual = await sha256(body);
  if (actual !== expected) throw new Error(`precache ${url}: content does not match this build`);
  // The body is already decoded: drop transfer-specific headers.
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  await cache.put(url, new Response(body, { status: 200, statusText: 'OK', headers }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      try {
        await Promise.all(Array.from(hashes, ([url, sha]) => precache(cache, url, sha)));
      } catch (e) {
        await caches.delete(cacheName);
        throw e;
      }
    })(),
  );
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
  const bare = strip(request.url);
  let url;
  if (request.mode === 'navigate') {
    // Only the app's own entry points get the shell; nested paths would
    // resolve the relative asset URLs wrongly. Shipped documents (the
    // license list) open as themselves, with or without a query.
    if (bare === scope || bare === index) url = index;
    else if (hashes.has(bare)) url = bare;
    else return;
  } else if (hashes.has(bare)) {
    url = bare;
  } else {
    return;
  }
  event.respondWith(caches.match(url, { cacheName }).then((cached) => cached ?? fetch(request)));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'skipWaiting') event.waitUntil(self.skipWaiting());
});
