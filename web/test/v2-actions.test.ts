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

test('typed schema, Trait and batch requests use the same strict cookie client', async () => {
  const entity_id = crypto.randomUUID();
  const trait_name = 'base.summary';
  const schema = { type: 'string' };
  const active = {
    trait_name,
    schema,
    active_version: 1,
    sync_policy: 'eager',
    description: null,
    updated_at: new Date().toISOString(),
    updated_by_actor_id: 'owner',
    updated_by_connection_id: 'ui',
    incompatible_traits: [],
    incompatible_report_omitted: false,
    incompatible_truncated: false,
  };
  const saved = {
    status: 'set',
    trait_name,
    entity_id,
    scope: 'global',
    schema_version: 1,
    revision: 1,
    is_secret: false,
  };
  const found = { status: 'found', entity_id, traits: [], lazy_omitted_traits: [] };
  const batch = { entities: [], missing_entity_ids: [entity_id] };
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const result of [active, saved, found, active, batch, { ...batch, unexpected: true }])
    fetch.mockResolvedValueOnce(Response.json(result));
  const web = createWebActions({ baseUrl: 'https://example.test', fetch });
  expect(
    (await web.invoke('schema_apply', { operation_id: 'apply', trait_name, schema })).active_version,
  ).toBe(1);
  expect(await web.invoke('trait_set', { operation_id: 'set', trait_name, entity_id, data: 'ok' })).toEqual(
    saved,
  );
  expect(await web.invoke('trait_list', { entity_id })).toEqual(found);
  expect(
    await web.invoke('schema_rollback', { operation_id: 'rollback', trait_name, target_version: 1 }),
  ).toEqual(active);
  expect(await web.invoke('graph_batch_read', { entity_ids: [entity_id] })).toEqual(batch);
  await expect(web.invoke('graph_batch_read', { entity_ids: [entity_id] })).rejects.toThrow();
  await expect(web.invoke('trait_list', { entity_id, scopes: ['entity:bad'] })).rejects.toThrow();
  expect(fetch.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'schema_apply',
    'trait_set',
    'trait_list',
    'schema_rollback',
    'graph_batch_read',
    'graph_batch_read',
  ]);
  for (const [, init] of fetch.mock.calls) expect(init?.credentials).toBe('include');
});

test('unsafe Trait data is rejected before the client parses or sends it', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const web = createWebActions({ baseUrl: 'https://example.test', fetch });
  const input = { operation_id: 'unsafe', entity_id: crypto.randomUUID(), trait_name: 'test' };
  for (const data of [
    JSON.parse('{"__proto__":{"x":1}}'),
    JSON.parse('['.repeat(3000) + '0' + ']'.repeat(3000)),
  ])
    await expect(web.invoke('trait_set', { ...input, data })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(fetch).not.toHaveBeenCalled();
});

test.each([401,403,503])('session restore retains HTTP status %i for retry and revocation',async status=>{
  const web = createWebActions({baseUrl:'https://example.test',fetch:async()=>new Response(null,{status})});
  await expect(web.session()).rejects.toMatchObject({status});
});
