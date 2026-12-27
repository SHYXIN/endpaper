// Endpaper Web service worker. It caches the app shell and static assets only.
// Encrypted notebook snapshots are never stored here; API responses are never handled.
const CACHE_NAME = 'endpaper-web-shell-v1';
const SHELL_URLS = ['/app/', '/app/app.js', '/app/app.css', '/app/manifest.webmanifest', '/app/icon.svg'];
const STATIC_URLS = new Set(['/app/app.js', '/app/app.css', '/app/manifest.webmanifest', '/app/icon.svg']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(
        SHELL_URLS.map(async (url) => {
          try {
            const response = await fetch(url, { cache: 'reload' });
            if (response.ok) await cache.put(url, response);
          } catch {
            // One missing asset should not block the rest of the shell cache.
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('endpaper-web-shell-') && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname === '/app' || url.pathname === '/app/') {
    event.respondWith(networkFirst(request, '/app/', request.mode === 'navigate'));
    return;
  }
  if (!STATIC_URLS.has(url.pathname)) return;
  event.respondWith(networkFirst(request, url.pathname, false));
});

async function networkFirst(request, cacheKey, navigation) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(cacheKey, response.clone());
    return response;
  } catch {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    if (navigation) {
      return new Response('Endpaper Web is offline and its app shell is not cached yet.', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response('', { status: 503 });
  }
}
