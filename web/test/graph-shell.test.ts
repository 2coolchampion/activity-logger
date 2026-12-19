import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../graph-shell.js', import.meta.url), 'utf8');
const origin = 'https://canvas.test';

const fonts = ['/fonts/Inter-Variable.woff2', '/fonts/Inter-Variable-Ext.woff2'];

function worker() {
  const listeners = new Map<string, (event: object) => void>();
  const cache = { put: vi.fn(), match: vi.fn() };
  const fetch = vi.fn();
  const caches = {
    open: async () => cache,
    keys: async () => ['graph-shell-old', 'graph-shell-test', 'other'],
    delete: vi.fn(),
  };
  const self = {
    clients: { claim: vi.fn() },
    GRAPH_SHELL: '/', GRAPH_ASSETS: ['/icons/favicon-48.png', ...fonts], GRAPH_VERSION: 'graph-shell-test',
    addEventListener: listeners.set.bind(listeners), skipWaiting: vi.fn(),
  };
  runInNewContext(source, { self, fetch, URL, Response, location: { origin }, caches });
  return {
    cache, fetch, self, caches,
    activate: () => new Promise<void>(resolve => listeners.get('activate')!({ waitUntil: resolve })),
    install: () => new Promise<void>(resolve => listeners.get('install')!({ waitUntil: resolve })),
    request(path: string, method = 'GET') {
      const respondWith = vi.fn();
      listeners.get('fetch')!({ request: new Request(new URL(path, origin), { method }), respondWith });
      return respondWith.mock.calls[0]?.[0] as Promise<Response> | undefined;
    },
  };
}

it.each([{ ok: true, redirected: true }, { ok: false, status: 404, redirected: false }])(
  'rejects invalid precache responses %o', async response => {
    const { fetch, cache, self, install } = worker();
    fetch.mockResolvedValue(response);
    await expect(install()).rejects.toThrow();
    expect(cache.put).not.toHaveBeenCalled();
    expect(self.skipWaiting).not.toHaveBeenCalled();
  },
);

it('precaches the root separately and limits offline fallback to the root and static files', async () => {
  const { fetch, cache, install, request } = worker();
  const saved = new Map<string, Response>();
  cache.put.mockImplementation((path: string, response: Response) => saved.set(path, response));
  fetch.mockImplementation(async (url: string) => url.endsWith('.woff2')
    ? new Response(readFileSync(new URL('../public' + url, import.meta.url)), { headers: { 'Content-Type': 'font/woff2' } })
    : new Response(url));
  await install();
  const options = { redirect: 'error', cache: 'reload' };
  const paths = ['/', '/icons/favicon-48.png', ...fonts];
  expect(fetch.mock.calls).toEqual(paths.map(path => [path, options]));
  expect(cache.put.mock.calls.map(([path]) => path).sort()).toEqual(paths.sort());
  for (const path of ['/?other=1', '/index.html', '/v2/session', '/v2/media/private', 'https://other.test/icons/favicon-48.png'])
    expect(request(path)).toBeUndefined();
  expect(request('/', 'POST')).toBeUndefined();
  fetch.mockRejectedValue(Error('offline'));
  cache.match.mockImplementation(async (path: string) => saved.get(path));
  expect(await (await request('/'))?.text()).toBe('/');
  expect(await (await request('/icons/favicon-48.png?v=1'))?.text()).toBe('/icons/favicon-48.png');
  for (const path of fonts) {
    const response = await request(path);
    expect(response?.headers.get('content-type')).toBe('font/woff2');
    expect(Buffer.from(await response!.arrayBuffer()).toString('ascii', 0, 4)).toBe('wOF2');
  }
  cache.match.mockResolvedValue({ redirected: true });
  expect((await request('/'))?.type).toBe('error');
});

it('invalidates fixed URLs when their bytes, HTML or worker change and rejects duplicate paths', async () => {
  const { publicAssets, shellVersion } = await import('../vite.config');
  expect(publicAssets).toEqual(expect.arrayContaining(fonts));
  const version = shellVersion(publicAssets);
  for (const changed of [...fonts.map(path => 'public' + path), 'public/icons/app-192.png', 'index.html', 'graph-shell.js']) {
    expect(shellVersion(publicAssets, path => path === changed ? Buffer.from('changed')
      : readFileSync(new URL('../' + path, import.meta.url)))).not.toBe(version);
  }
  expect(() => shellVersion([...publicAssets, '/favicon.ico'])).toThrow(/Duplicate/);
  expect(() => shellVersion(publicAssets, () => { throw Error('missing'); })).toThrow(/missing/);
});

it('upgrades just the old graph shell before claiming clients', async () => {
  const { activate, caches, self } = worker();
  await activate();
  expect(caches.delete.mock.calls).toEqual([['graph-shell-old']]);
  expect(self.clients.claim).toHaveBeenCalledOnce();
});
