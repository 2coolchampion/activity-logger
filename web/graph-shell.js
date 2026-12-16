// The build supplies a closed list of static assets. Never cache API data.
const shell = self.GRAPH_SHELL;
const assets = self.GRAPH_ASSETS;
const version = self.GRAPH_VERSION;
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(version);
      await Promise.all([shell, ...assets].map(async (url) => {
        const response = await fetch(url, { redirect: 'error' });
        if (!response.ok || response.redirected) throw new Error('Invalid shell response for ' + url);
        await cache.put(url, response);
      }));
      await self.skipWaiting();
    })(),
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
  const navigation = url.pathname === '/' && ['sync','text','canvas','views'].some(key => url.searchParams.get(key) === '1');
  if (!navigation && !assets.includes(url.pathname)) return;
  event.respondWith(
    fetch(event.request).catch(async () => {
      const cache = await caches.open(version);
      const cached = await cache.match(navigation ? shell : url.pathname);
      return cached && !cached.redirected ? cached : Response.error();
    }),
  );
});
