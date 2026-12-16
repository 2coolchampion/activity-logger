import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../graph-shell.js', import.meta.url), 'utf8');
const origin = 'https://canvas.test';

function worker() {
  const listeners = new Map<string, (event: object) => void>();
  const cache = { put: vi.fn(), match: vi.fn() };
  const fetch = vi.fn();
  const self = {
    GRAPH_SHELL: '/', GRAPH_ASSETS: ['/journal.svg'], GRAPH_VERSION: 'graph-shell-test',
    addEventListener: listeners.set.bind(listeners), skipWaiting: vi.fn(),
  };
  runInNewContext(source, { self, fetch, URL, Response, location: { origin }, caches: { open: async () => cache } });
  return {
    cache, fetch, self,
    install: () => new Promise<void>(resolve => listeners.get('install')!({ waitUntil: resolve })),
    request(path: string, method = 'GET') {
      const respondWith = vi.fn();
      listeners.get('fetch')!({ request: new Request(new URL(path, origin), { method }), respondWith });
      return respondWith.mock.calls[0]?.[0] as Promise<Response> | undefined;
    },
  };
}

it.each([{ ok: true, redirected: true }, { ok: false, redirected: false }])(
  'rejects invalid precache responses %o', async response => {
    const { fetch, cache, self, install } = worker();
    fetch.mockResolvedValue(response);
    await expect(install()).rejects.toThrow();
    expect(cache.put).not.toHaveBeenCalled();
    expect(self.skipWaiting).not.toHaveBeenCalled();
  },
);

it('precaches the root separately and limits offline fallback to graph routes and static files', async () => {
  const { fetch, cache, install, request } = worker();
  fetch.mockImplementation(async (url: string) => new Response(url));
  await install();
  expect(fetch.mock.calls).toEqual([['/', { redirect: 'error' }], ['/journal.svg', { redirect: 'error' }]]);
  expect(cache.put.mock.calls.map(([path]) => path).sort()).toEqual(['/', '/journal.svg']);
  for (const path of ['/', '/?other=1', '/index.html', '/v2/session', '/v2/media/private', 'https://other.test/journal.svg'])
    expect(request(path)).toBeUndefined();
  expect(request('/?sync=1', 'POST')).toBeUndefined();
  fetch.mockRejectedValue(Error('offline'));
  cache.match.mockImplementation(async (path: string) => new Response(path));
  for (const key of ['sync', 'text', 'canvas', 'views'])
    expect(await (await request('/?' + key + '=1'))?.text()).toBe('/');
  expect(await (await request('/journal.svg?v=1'))?.text()).toBe('/journal.svg');
  cache.match.mockResolvedValue({ redirected: true });
  expect((await request('/?canvas=1'))?.type).toBe('error');
});
