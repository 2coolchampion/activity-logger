import { Client } from 'pg';
import { beforeEach, expect, test } from 'vitest';
import {
  ActionForbiddenError,
  applyPull,
  emptyReplica,
  executeAction,
  graphScopes,
  syncActionRegistry,
  type ActionAuthContext,
} from '../src/index.ts';
import { PostgresActionStore } from '../src/postgres/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';

const connectionString = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
let auth: ActionAuthContext, store: PostgresActionStore, db: Client, peer: PostgresActionStore;
beforeEach(async (context) => {
  const schema = 'sync_' + crypto.randomUUID().replaceAll('-', '');
  db = new Client({ connectionString });
  const second = new Client({ connectionString });
  await Promise.all([db.connect(), second.connect()]);
  context.onTestFinished(async () => {
    await second.end();
    try {
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await db.end();
    }
  });
  await runCoreMigrations(db, { schema });
  for (const c of [db, second]) await c.query('SET search_path TO ' + schema);
  store = new PostgresActionStore(db);
  peer = new PostgresActionStore(second);
  auth = {
    ...(await store.ensureTenantForOwner('owner')),
    actorId: 'owner',
    connection: { id: 'test', clientName: 'browser', label: 'test', ownerLabel: null },
    scopes: graphScopes,
    excludedEntityIds: [],
    transport: 'ui',
    expiresAtMs: null,
    revokedAtMs: null,
  };
  await store.upsertConnectionPolicy(auth);
});
function call(name: string, input: Record<string, unknown> = {}, target = store, as = auth) {
  return executeAction(syncActionRegistry, name, { operation_id: crypto.randomUUID(), ...input }, as, target);
}
async function create() {
  return String((await call('entity_create')).entity_id);
}
test('concurrent commits, bounded pages, duplicate receipts and compaction', async () => {
  await create();
  const op = { operation_id: crypto.randomUUID() };
  const [a, b] = await Promise.all([call('entity_create', op), call('entity_create', op, peer)]);
  expect(a).toEqual(b);
  expect([store.syncSeq, peer.syncSeq]).toEqual([2, 2]);
  for (let i = 0; i < 5; i++) await Promise.all([call('entity_create'), call('entity_create', {}, peer)]);
  const { rows } = await db.query('SELECT seq::int FROM sync_log ORDER BY seq');
  expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  const seen: number[] = [];
  for (let cursor = 1; cursor < 12;) {
    const page = await store.pullSync(auth, { afterSeq: cursor, limit: 2 });
    if (page.mode !== 'delta') throw Error('Expected delta');
    seen.push(...page.entries.map((e) => e.seq));
    cursor = page.nextSeq;
  }
  expect(seen).toEqual(rows.slice(1).map((r) => r.seq));
  await store.compactSyncLog(auth.tenantId, 8);
  const snapshot = await store.pullSync(auth, { afterSeq: 5 });
  expect(snapshot).toMatchObject({ mode: 'snapshot', snapshotSeq: 12, compactionFloorSeq: 8 });
  if (snapshot.mode === 'snapshot') expect(snapshot.snapshot.entities).toHaveLength(12);
  expect(await call('entity_create', op)).toEqual(a);
  expect(store.syncSeq).toBe(2);
});
test('CAS races expose the winning snapshot only to an authorized reader', async () => {
  const entity_id = await create(),
    trait_name = '#summary';
  await call('schema_apply', { trait_name, schema: {} });
  const key = { entity_id, trait_name };
  await call('trait_put', { ...key, data: 'initial' });
  const results = await Promise.allSettled(
    [store, peer].map((s, i) => call('trait_put', { ...key, base_revision: 1, data: 'winner' + i }, s)),
  );
  const winner = results.findIndex((r) => r.status === 'fulfilled');
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(results[1 - winner]).toMatchObject({
    status: 'rejected',
    reason: {
      status: 409,
      code: 'conflict',
      details: {
        entityId: entity_id,
        currentRevision: 2,
        expectedBaseRevision: 1,
        serverSnapshot: { data: 'winner' + winner },
      },
    },
  });
  await expect(
    call('trait_delete', { ...key, base_revision: 1 }, store, { ...auth, scopes: ['graph:write'] }),
  ).rejects.toMatchObject({ details: { serverSnapshot: null } });
  await call('trait_delete', { ...key, base_revision: 2 });
  expect(await call('trait_put', { ...key, data: 'new' })).toMatchObject({ revision: 4 });
  const edge = { source_id: entity_id, target_id: await create(), relation_type: 'owns' };
  await call('edge_create', edge);
  await call('edge_update', { ...edge, base_revision: 1 });
  await expect(call('edge_delete', { ...edge, base_revision: 1 })).rejects.toMatchObject({
    details: { currentRevision: 2 },
  });
  await call('edge_delete', { ...edge, base_revision: 2 });
  await call('entity_update', { entity_id, base_revision: 1, sync_policy: 'lazy' });
  await expect(call('entity_delete', { entity_id, base_revision: 1 })).rejects.toMatchObject({ status: 409 });
  await call('entity_delete', { entity_id, base_revision: 2 });
});
test('policy changes, current visibility, lazy isolation and safe removal', async () => {
  const entity_id = await create();
  for (const [trait_name, data, sync_policy] of [
    ['#summary', 'short', 'eager'],
    ['#run-log', 'history', 'lazy'],
  ]) {
    await call('schema_apply', { trait_name, schema: {}, sync_policy });
    await call('trait_put', { entity_id, trait_name, data });
  }
  const initial = await store.pullSync(auth, { afterSeq: 0 });
  expect(JSON.stringify(initial)).toContain('short');
  expect(JSON.stringify(initial)).not.toContain('history');
  expect(initial).toMatchObject({ snapshot: { lazyTraitsByEntity: { [entity_id]: ['#run-log'] } } });
  expect(await store.fetchLazyEntityTraits(auth, entity_id)).toMatchObject([{ data: 'history' }]);
  await call('entity_update', {
    entity_id,
    base_revision: 1,
    is_secret: true,
    source_sensor_id: 'classified',
  });
  const limited = { ...auth, scopes: ['graph:read', 'graph:write'] };
  const delta = await store.pullSync(limited, { afterSeq: 1, includeLazy: true });
  expect(delta.policyFingerprint).not.toBe(initial.policyFingerprint);
  expect(delta).toMatchObject({
    entries: expect.arrayContaining([
      { seq: 6, recordKind: 'tombstone', recordKey: entity_id, opKind: 'delete', revision: 2 },
    ]),
  });
  expect(JSON.stringify(delta)).not.toMatch(/classified|history|short/);
  await expect(call('entity_update', { entity_id, base_revision: 1 }, store, limited)).rejects.toMatchObject({
    status: 404,
  });
  await expect(store.pullSync({ ...auth, scopes: [] }, { afterSeq: 0 })).rejects.toThrow(
    ActionForbiddenError,
  );
  for (const reader of [limited, { ...auth, excludedEntityIds: [entity_id] }]) {
    const snapshot = await store.pullSync(reader, { afterSeq: 0, includeLazy: true });
    expect(snapshot.policyFingerprint).not.toBe(initial.policyFingerprint);
    expect(snapshot).toMatchObject({ snapshot: { entities: [], traits: [] } });
    expect(await store.fetchLazyEntityTraits(reader, entity_id)).toEqual([]);
  }
});

test('an uncommitted sequence remains invisible and rollback leaves no gap', async () => {
  await create();
  const record = store.recordOperation.bind(store);
  let observed = false;
  store.recordOperation = async (...args) => {
    await record(...args);
    const before = await peer.pullSync(auth, { afterSeq: 1 });
    expect(before).toMatchObject({ mode: 'delta', latestSeq: 1, entries: [] });
    observed = true;
    throw new Error('abort before commit');
  };
  await expect(create()).rejects.toThrow('abort before commit');
  expect(observed).toBe(true);
  store.recordOperation = record;
  await create();
  expect(store.syncSeq).toBe(2);
  expect((await db.query('SELECT count(*)::int AS n FROM entities')).rows[0].n).toBe(2);
});

test('a redirected resolver slot never replays a historical target that is now hidden', async () => {
  const container_id = await create();
  const former = await create();
  const current = await create();
  const slot = { container_id, slot_key: 'focus' };
  await call('resolver_slot_upsert', { ...slot, target_entity_id: former });
  await call('resolver_slot_upsert', { ...slot, target_entity_id: current });
  await call('entity_update', { entity_id: former, base_revision: 1, is_secret: true });
  // Bound the page before the entity tombstone. The live slot is public.
  const options = { afterSeq: 3, limit: 2 };
  for (const reader of [
    { ...auth, scopes: ['graph:read'] },
    { ...auth, excludedEntityIds: [former] },
  ]) {
    const delta = await store.pullSync(reader, options);
    expect(delta).toMatchObject({ mode: 'delta', nextSeq: 5 });
    expect(JSON.stringify(delta)).not.toContain(former);
    expect(JSON.stringify(delta)).toContain(current);
  }
  expect(JSON.stringify(await store.pullSync(auth, options))).toContain(former);
});

test.each(['secret', 'deleted'])('filtered replicas drop dependencies when a target becomes %s', async (change) => {
  const entity_id = await create();
  const target = await create();
  const trait_name = '#summary';
  await call('schema_apply', { trait_name, schema: {} });
  await call('trait_put', { entity_id, trait_name, scope: 'entity:' + target, data: 'scoped' });
  await call('edge_create', { source_id: entity_id, target_id: target, relation_type: 'owns' });
  await call('resolver_slot_upsert', { container_id: entity_id, slot_key: 'focus', target_entity_id: target });
  const reader = { ...auth, scopes: ['graph:read'] };
  const filtered = (afterSeq: number) => store.pullSync(reader, { afterSeq, entityIds: [entity_id] });
  const initial = applyPull(emptyReplica(auth.tenantId, ''), await filtered(0));
  expect(initial.snapshot.entities).toHaveLength(1);
  expect(initial.snapshot.edges).toHaveLength(2);
  expect(initial.snapshot.traits).toHaveLength(1);
  const input = { entity_id: target, base_revision: 1 };
  if (change === 'secret') await call('entity_update', { ...input, is_secret: true });
  else {
    const container_id = target;
    const { impact_token } = await executeAction(syncActionRegistry, 'container_deletion_impact', { container_id }, auth, store);
    await call('container_retire', { container_id, impact_token, base_revision: 1 });
  }
  const page = await filtered(initial.cursor);
  const next = applyPull(initial, page);
  expect(next.snapshot).toMatchObject({ entities: [{ entity_id }], edges: [], traits: [] });
  expect(JSON.stringify(page)).not.toContain(target);
  expect(next.cursor).toBe(initial.cursor + 1);
  if (change === 'secret') {
    await call('entity_update', { entity_id: target, base_revision: 2, sync_policy: 'lazy' });
    const hidden = await filtered(next.cursor);
    expect(hidden).toMatchObject({ mode: 'delta', entries: [] });
    await call('entity_update', { entity_id: target, base_revision: 3, is_secret: false });
    const restored = applyPull(next, await filtered(next.cursor));
    expect(restored.snapshot).toEqual(initial.snapshot);
  }
});

test('CAS creation cannot distinguish absent and existing records behind hidden endpoints', async () => {
  const source_id = await create();
  const target_id = await create();
  const trait_name = '#summary';
  await call('schema_apply', { trait_name, schema: {} });
  await call('entity_update', { entity_id: target_id, base_revision: 1, is_secret: true });
  const limited = { ...auth, scopes: ['graph:read', 'graph:write'] };
  for (const [name, input] of [
    ['trait_put', { entity_id: source_id, scope: 'entity:' + target_id, trait_name, data: 'draft' }],
    ['edge_create', { source_id, target_id, relation_type: 'owns' }],
  ] as const) {
    const attempt = () => call(name, { ...input, base_revision: 0 }, store, limited);
    const hidden = { status: 404, code: 'not_found', message: 'Not found.' };
    await expect(attempt()).rejects.toMatchObject(hidden);
    await call(name, input);
    await expect(attempt()).rejects.toMatchObject(hidden);
  }
});

test('schema creation and replacement compare the locked active version', async () => {
  const input = { trait_name: '#summary', base_version: 0, schema: { type: 'string' } };
  await call('schema_apply', input);
  await expect(call('schema_apply', { ...input, schema: {} }, peer)).rejects.toMatchObject({
    status: 409,
    details: {
      recordKey: 'schema/#summary',
      expectedBaseRevision: 0,
      currentRevision: 1,
      serverSnapshot: { active_version: 1, schema: input.schema },
    },
  });
  expect(await call('schema_apply', { ...input, base_version: 1 })).toMatchObject({ active_version: 2 });
  await expect(call('schema_apply', { ...input, base_version: 1 })).rejects.toMatchObject({
    status: 409, details: { currentRevision: 2 },
  });
});
