import { afterEach, expect, test, vi } from 'vitest';
import * as api from '../src/api';

afterEach(() => vi.unstubAllGlobals());

test('encodes filters, ids and edge envelopes without losing zero', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ entities: [{ id: 'a/b' }] }))
    .mockResolvedValueOnce(Response.json({ edges: [{ edge_id: 'edge' }] }))
    .mockResolvedValueOnce(Response.json({ edges: [] }));
  vi.stubGlobal('fetch', fetch);
  expect(await api.listEntities({ recent: true, roots: true, q: 'a & b', limit: 0 })).toEqual([{ id: 'a/b' }]);
  expect(await api.getChildren('a/b')).toEqual([{ edge_id: 'edge' }]);
  expect(await api.getBacklinks('a/b')).toEqual([]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/entities?recent=1&roots=1&q=a+%26+b&limit=0', '/api/entities/a%2Fb/children', '/api/entities/a%2Fb/backlinks',
  ]);
});

test('sends binary bytes and percent-encoded filenames without JSON wrapping', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const bytes = new Blob([new Uint8Array([0, 255])], { type: 'image/png' });
  await api.uploadBlob('a', bytes, 'č 1.png');
  expect(fetch).toHaveBeenCalledWith('/api/entities/a/blob', {
    method: 'POST', body: bytes, headers: { 'Content-Type': 'image/png', 'X-Blob-Name': '%C4%8D%201.png' },
  });
});

test('preserves the server conflict reason for links', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ code: 'conflict', error: 'Containment cycle' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  await expect(api.createEdge('b', 'a')).rejects.toMatchObject({
    status: 409, code: 'conflict', message: 'Containment cycle',
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ source_id: 'b', target_id: 'a' });
});
