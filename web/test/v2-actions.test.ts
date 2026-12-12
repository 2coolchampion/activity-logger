import { expect, test, vi } from 'vitest';
import { createWebActions } from '../src/v2-actions';

test('only login receives the owner code, and action requests and responses are strict', async () => {
  const storage = { setItem: vi.fn() };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  try {
    const entity_id = crypto.randomUUID();
    const missing = { status: 'not_found', entity_id };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          authenticated: true,
          tenant_id: crypto.randomUUID(),
          expires_at: new Date().toISOString(),
        }),
      )
      .mockResolvedValueOnce(Response.json(missing))
      .mockResolvedValueOnce(Response.json({ ...missing, unexpected: true }))
      .mockResolvedValueOnce(Response.json({ authenticated: false }));
    const web = createWebActions({ baseUrl: 'https://example.test', fetch });
    await web.login('owner-code');
    const forged = { entity_id, tenant_id: crypto.randomUUID() };
    await expect(web.invoke('entity_get', forged)).rejects.toThrow();
    expect(await web.invoke('entity_get', { entity_id })).toEqual(missing);
    await expect(web.invoke('entity_get', { entity_id })).rejects.toThrow();
    await web.logout();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[1]?.[0]).toBe('https://example.test/v2/actions/entity_get');
    for (const [, init] of fetch.mock.calls) expect(init?.credentials).toBe('include');
    expect(JSON.stringify(fetch.mock.calls.slice(1))).not.toContain('owner-code');
    expect(storage.setItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('owner login requests secret access only with explicit consent', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}));
  const web = createWebActions({ baseUrl: 'https://example.test', fetch });
  await web.login('code');
  await web.login('code', { allowSecret: true });
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { code: 'code', allow_secret: false },
    { code: 'code', allow_secret: true },
  ]);
});
