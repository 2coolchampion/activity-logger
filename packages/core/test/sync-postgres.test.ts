import { Client } from 'pg';
import { beforeEach, expect, test } from 'vitest';
import {
  ActionForbiddenError,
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
