// The build supplies a closed list of static assets. Never cache API data.
const assets = self.GRAPH_ASSETS;
const version = self.GRAPH_VERSION;
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(version)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('graph-shell-') && key !== version) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || event.request.method !== 'GET') return;
  const navigation = url.pathname === '/' && ['sync','text'].some(key => url.searchParams.get(key) === '1');
  if (!navigation && (!url.pathname.startsWith('/assets/') || !assets.includes(url.pathname))) return;
  event.respondWith(
    fetch(event.request).catch(async () => {
      const cache = await caches.open(version);
      return (await cache.match(navigation ? '/index.html' : url.pathname)) || Response.error();
    }),
  );
});
