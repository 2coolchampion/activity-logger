import { Client } from 'pg';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  ActionForbiddenError,
  ActionValidationError,
  actionRegistry,
  executeAction,
  type ActionAuthContext,
} from '../src/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { PostgresActionStore } from '../src/postgres/index.ts';
const connectionString = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
describe('Postgres scoped graph', () => {
  let db: Client;
  let store: PostgresActionStore;
  let owner: ActionAuthContext;
  const call = (name: string, input: unknown, auth = owner) =>
    executeAction(actionRegistry, name, input, auth, store);
  async function grant(hash: string, scopes: string[], excludedEntityIds: string[] = []) {
    const tenant = await store.ensureTenantForOwner(hash);
    const auth: ActionAuthContext = {
      ...tenant,
      actorId: 'actor',
      transport: 'ui',
      connection: { id: crypto.randomUUID(), clientName: 'UI', ownerLabel: null, label: 'test' },
      scopes,
      excludedEntityIds,
      expiresAtMs: null,
      revokedAtMs: null,
    };
    await store.upsertConnectionPolicy(auth);
    return auth;
  }
  beforeEach(async (context) => {
    const schema = 'test_' + crypto.randomUUID().replaceAll('-', '');
    db = new Client({ connectionString });
    await db.connect();
    context.onTestFinished(async () => {
      try {
        await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await db.end();
      }
    });
    await runCoreMigrations(db, { schema });
    await runCoreMigrations(db, { schema });
    await db.query('SET search_path TO ' + schema);
    store = new PostgresActionStore(db);
    owner = await grant('first', ['graph:read', 'graph:read-secret', 'graph:write', 'schema:write']);
  });
  const op = () => ({ operation_id: crypto.randomUUID() });
  const trait_name = 'project.meta';
  const apply = (schema: unknown, auth = owner) =>
    call('schema_apply', { ...op(), trait_name, schema }, auth);
  const create = async (auth = owner, is_secret = false) =>
    String((await call('entity_create', { ...op(), is_secret }, auth)).entity_id);
  test('runtime definitions retain data, version numbers, policy and rollback attribution', async () => {
    const entity_id = await create();
    const set = (data: unknown) => call('trait_set', { ...op(), entity_id, trait_name, data });
    await expect(set(1)).rejects.toThrow(ActionValidationError);
    await expect(apply({ type: 'oops' })).rejects.toThrow(ActionValidationError);
    await apply({ type: 'string' });
    await expect(set(1)).rejects.toThrow(ActionValidationError);
    await set('original');
    expect(
      await call('schema_apply', { ...op(), trait_name, schema: { type: 'integer' }, sync_policy: 'lazy' }),
    ).toMatchObject({ active_version: 2, incompatible_traits: [{ entity_id }] });
    await set(42);
    const rollback = { ...op(), trait_name, target_version: 1, reason: 'restore' };
    const restored = await call('schema_rollback', rollback);
    expect(restored).toMatchObject({
      active_version: 1,
      sync_policy: 'eager',
      incompatible_traits: [{ entity_id, scope: 'global' }],
    });
    expect(await call('schema_rollback', rollback)).toEqual(restored);
    expect(await call('trait_list', { entity_id })).toMatchObject({
      traits: [
        { data: 42, schema_version: 2, schema_status: 'needs_repair', validation_errors: [{ path: '$' }] },
      ],
    });
    expect(await apply({ type: 'integer' })).toMatchObject({ active_version: 3 });
    expect(await call('schema_list', { include_history: true, include_audit: true })).toMatchObject({
      schemas: [
        {
          versions: [{ version: 1 }, { version: 2 }, { version: 3 }],
          audit: [
            { event_type: 'apply' },
            { from_version: 1, to_version: 2 },
            {
              event_type: 'rollback',
              from_version: 2,
              to_version: 1,
              actor_id: 'actor',
              created_at: expect.any(String),
              reason: 'restore',
            },
            { to_version: 3 },
          ],
        },
      ],
    });
  });
  test('typed links, backlinks, depth, slots and index plans', async () => {
    const a = await create(),
      b = await create(),
      c = await create();
    for (const relation_type of ['owns', 'pulls', 'defined_by', 'has_resource', 'transition']) {
      const edge = { source_id: a, target_id: b, relation_type, props: { label: 'inert' } };
      expect(await call('edge_upsert', { ...op(), ...edge })).toMatchObject({ revision: 1 });
      expect(await call('edge_upsert', { ...op(), ...edge, base_revision: 2 })).toMatchObject({
        status: 'conflict',
        current_revision: 1,
      });
    }
    await call('edge_upsert', { ...op(), source_id: b, target_id: c, relation_type: 'owns' });
    expect(
      await call('edge_traverse', {
        entity_id: c,
        direction: 'incoming',
        relation_types: ['owns'],
        max_depth: 2,
      }),
    ).toMatchObject({
      edges: [
        { source_id: b, depth: 1 },
        { source_id: a, props: { label: 'inert' }, depth: 2 },
      ],
    });
    expect((await call('edge_traverse', { entity_id: a })).edges).toHaveLength(5);
    expect(
      (await call('edge_traverse', { entity_id: a, direction: 'both', max_depth: 4, limit: 2 })).edges,
    ).toHaveLength(2);
    const slot = {
      container_id: a,
      target_entity_id: c,
      slot_key: 'hello',
      query_spec: { relation: 'owns' },
      fallback_text: 'empty',
    };
    await call('resolver_slot_upsert', { ...op(), ...slot });
    expect(await call('resolver_slot_list', { container_id: a })).toMatchObject({ slots: [slot] });
    await store.transaction(async () => {
      await db.query('SET LOCAL enable_seqscan = off');
      const explain = async (sql: string, values: string[]) =>
        JSON.stringify((await db.query('EXPLAIN (FORMAT JSON) ' + sql, values)).rows);
      expect(
        await explain(
          'SELECT source_id FROM edges WHERE tenant_id=$1 AND target_id=$2 AND relation_type=$3 ORDER BY source_id',
          [owner.tenantId, b, 'owns'],
        ),
      ).toContain('edges_reverse_lookup');
      expect(
        await explain('SELECT entity_id FROM traits WHERE data_jsonb @> $1::jsonb', ['{"title":"abc"}']),
      ).toContain('traits_data_gin');
    });
  });
  test('tenant, project and client layers, lazy reads, freshness and JSONB search', async () => {
    const other = await grant('second', [...owner.scopes]);
    const a = await create(),
      b = await create();
    const projectA = 'entity:' + a,
      projectB = 'entity:' + b;
    const android = 'client:android',
      canvas = 'client:web-canvas';
    const ids = [];
    for (const auth of [owner, other]) {
      const entity_id = await create(auth);
      ids.push(entity_id);
      await apply({ type: 'object' }, auth);
      for (const scope of ['global', android, canvas, ...(auth === owner ? [projectA, projectB] : [])]) {
        const sensor =
          scope === 'global'
            ? {}
            : {
                verified_at: '2020-01-01T00:00:00Z',
                stale_after: scope === android ? '2021-01-01T00:00:00Z' : '2099-01-01T00:00:00Z',
                source_sensor_id: 'test-sensor',
              };
        await call(
          'trait_set',
          { ...op(), entity_id, trait_name, scope, data: { title: auth.ownerHash, scope }, ...sensor },
          auth,
        );
      }
      await call(
        'edge_upsert',
        { ...op(), source_id: entity_id, target_id: entity_id, relation_type: 'owns' },
        auth,
      );
    }
    const [entity_id, foreign] = ids;
    await call('schema_apply', { ...op(), trait_name: '#run-log', schema: {}, sync_policy: 'lazy' });
    await call('trait_set', { ...op(), entity_id, trait_name: '#run-log', data: [1, 2] });
    expect(await call('trait_list', { entity_id, scopes: [projectA, android] })).toMatchObject({
      lazy_omitted_traits: ['#run-log'],
      traits: [
        { scope: 'global', freshness: { status: 'unverified' } },
        { scope: projectA, freshness: { status: 'fresh' } },
        { scope: android, freshness: { status: 'stale', source_sensor_id: 'test-sensor' } },
      ],
    });
    expect(
      await call('trait_list', { entity_id, trait_names: ['#run-log'], include_lazy: true }),
    ).toMatchObject({ traits: [{ data: [1, 2] }] });
    expect(
      await call('graph_batch_read', { entity_ids: ids, scopes: [projectB, canvas], include_global: false }),
    ).toMatchObject({
      missing_entity_ids: [foreign],
      entities: [{ traits: [{ scope: projectB }, { scope: canvas }] }],
    });
    expect(
      await call('graph_search', {
        data_contains: { title: 'first' },
        text_query: 'FiRST',
        scopes: [android],
      }),
    ).toMatchObject({ matches: [{ entity_id, scope: android }] });
    expect(await call('graph_search', { text_query: 'second' })).toEqual({ matches: [] });
    expect(await call('graph_search', { trait_name: '#run-log' })).toEqual({ matches: [] });
    expect(await call('graph_search', { trait_name: '#run-log', include_lazy: true })).toMatchObject({
      matches: [{ data: [1, 2] }],
    });
    expect(await call('edge_traverse', { entity_id: foreign })).toMatchObject({ status: 'not_found' });
    expect(await call('trait_set', { ...op(), entity_id: foreign, trait_name, data: {} })).toMatchObject({
      status: 'not_found',
    });
    expect(
      await call('edge_upsert', { ...op(), source_id: entity_id, target_id: foreign, relation_type: 'owns' }),
    ).toMatchObject({ status: 'not_found' });
    await expect(call('graph_batch_read', { entity_ids: [a, a] })).rejects.toThrow(ActionValidationError);
  });
  test('secret resources, hidden contexts and exclusions cannot be used for reads, overwrites, expansion or replay', async () => {
    const limited = await grant('first', ['graph:read', 'graph:write', 'schema:write']);
    const a = await create(),
      b = await create(),
      hidden = await create(owner, true),
      excluded = await create();
    const restricted = await grant('first', [...owner.scopes], [excluded]);
    await apply({ type: 'string' });
    const secret = { ...op(), entity_id: a, trait_name, is_secret: true, data: 'classified' };
    await call('trait_set', secret);
    const edge = {
      ...op(),
      source_id: a,
      target_id: b,
      relation_type: 'owns',
      is_secret: true,
      props: { text: 'classified' },
    };
    const slot = {
      ...op(),
      container_id: a,
      target_entity_id: b,
      slot_key: 'private',
      is_secret: true,
      fallback_text: 'classified',
    };
    await call('edge_upsert', edge);
    await call('resolver_slot_upsert', slot);
    for (const [name, input] of [
      ['trait_set', secret],
      ['edge_upsert', edge],
      ['resolver_slot_upsert', slot],
    ] as const) {
      await expect(call(name, input, limited)).rejects.toThrow(ActionForbiddenError);
      const result = await call(name, { ...input, ...op(), is_secret: false, base_revision: 100 }, limited);
      expect(result.status).toBe('not_found');
      expect(result).not.toHaveProperty('current_revision');
      await expect(call(name, { ...input, ...op(), scope: 'client:android' }, limited)).rejects.toThrow(
        ActionForbiddenError,
      );
    }
    for (const [id, auth] of [
      [hidden, limited],
      [excluded, restricted],
    ] as const) {
      const scope = 'entity:' + id;
      for (const input of [{ entity_id: id }, { entity_id: a, scope }]) {
        const data = { ...op(), ...input, trait_name, data: 'classified' };
        await call('trait_set', data);
        expect(await call('trait_set', { ...data, ...op() }, auth)).toMatchObject({ status: 'not_found' });
      }
      for (const [source_id, target_id] of [
        [a, id],
        [id, b],
      ]) {
        const input = { ...op(), source_id, target_id, relation_type: 'pulls' };
        await call('edge_upsert', input);
        expect(await call('edge_upsert', { ...input, ...op() }, auth)).toMatchObject({ status: 'not_found' });
      }
      const link = { ...op(), container_id: a, slot_key: id, target_entity_id: id };
      await call('resolver_slot_upsert', link);
      expect(
        await call('resolver_slot_upsert', { ...link, ...op(), target_entity_id: b }, auth),
      ).toMatchObject({ status: 'not_found' });
      for (const name of ['edge_traverse', 'trait_list'])
        expect(await call(name, { entity_id: id }, auth)).toEqual({ entity_id: id, status: 'not_found' });
      const batch = await call(
        'graph_batch_read',
        { entity_ids: [a, id], include_edges: true, include_resolver_slots: true, scopes: [scope] },
        auth,
      );
      expect(batch.missing_entity_ids).toEqual([id]);
      expect(JSON.stringify(batch.entities)).not.toContain(id);
    }
    const reader = { ...limited, excludedEntityIds: [excluded] };
    expect(await call('trait_list', { entity_id: a }, reader)).toMatchObject({ traits: [] });
    expect(await call('graph_search', { text_query: 'classified' }, reader)).toEqual({ matches: [] });
    expect(await call('edge_traverse', { entity_id: a, max_depth: 4 }, reader)).toMatchObject({ edges: [] });
    expect(await call('resolver_slot_list', { container_id: a }, reader)).toMatchObject({ slots: [] });
    expect(await apply({ type: 'number' }, reader)).toMatchObject({ incompatible_traits: [] });
    const rollback = { ...op(), trait_name, target_version: 2 };
    await apply({ type: 'string' });
    expect(await call('schema_rollback', rollback, reader)).toMatchObject({ incompatible_traits: [] });
    const report = { ...rollback, ...op() };
    const result = await call('schema_rollback', report);
    expect(result.incompatible_traits).toHaveLength(5);
    expect(JSON.stringify(result)).not.toContain('classified');
    await expect(call('schema_rollback', report, reader)).rejects.toThrow(ActionForbiddenError);
    expect(await call('trait_list', { entity_id: a })).toMatchObject({
      traits: [{ data: 'classified', is_secret: true, schema_status: 'needs_repair', revision: 1 }],
    });
  });
  test('schema reports require graph reads, including replay of empty and truncated reports', async () => {
    const editor = await grant('first', ['schema:write']);
    const reader = await grant('first', ['schema:write', 'graph:read']);
    const entity_id = await create();
    await apply({});
    await db.query(
      `INSERT INTO traits(tenant_id,entity_id,trait_name,scope_kind,scope_key,schema_version,data_jsonb,is_secret)
       SELECT $1,$2,$3,'client','client:' || i,1,'1'::jsonb,i>500 FROM generate_series(1,502) AS i`,
      [owner.tenantId, entity_id, trait_name],
    );
    expect(await store.schemas.candidates(owner, trait_name, false)).toHaveLength(501);
    const omitted = {
      incompatible_report_omitted: true,
      incompatible_truncated: false,
      incompatible_traits: [],
    };
    const change = { ...op(), trait_name, schema: { type: 'string' } };
    expect(await call('schema_apply', change, editor)).toMatchObject(omitted);
    const rollback = { ...op(), trait_name, target_version: 1 };
    expect(await call('schema_rollback', rollback, editor)).toMatchObject(omitted);
    const report = await call('schema_apply', { ...change, ...op() }, reader);
    expect(report).toMatchObject({ incompatible_report_omitted: false, incompatible_truncated: false });
    expect(report.incompatible_traits).toHaveLength(500);
    const full = await apply(change.schema);
    expect(full.incompatible_truncated).toBe(true);
    expect(full.incompatible_traits).toHaveLength(500);
    const compatible = { ...rollback, ...op() };
    expect(await call('schema_rollback', compatible)).toMatchObject({
      incompatible_report_omitted: false,
      incompatible_truncated: true,
      incompatible_traits: [],
    });
    for (const auth of [editor, reader])
      for (const target_version of [1, 2])
        await expect(call('schema_rollback', { ...compatible, target_version }, auth)).rejects.toThrow(
          ActionForbiddenError,
        );
    const empty = { ...change, ...op(), schema: {} };
    await call('schema_apply', empty, reader);
    await expect(call('schema_apply', empty, editor)).rejects.toThrow(ActionForbiddenError);
  });
  test('schema and graph permissions are independent', async () => {
    for (const scope of ['graph:read', 'graph:write', 'schema:write']) {
      const auth = await grant('first', [scope]);
      for (const name of [
        'schema_apply',
        'schema_rollback',
        'entity_create',
        'entity_update',
        'trait_set',
        'edge_upsert',
        'resolver_slot_upsert',
      ]) {
        if (scope !== (name.startsWith('schema_') ? 'schema:write' : 'graph:write'))
          await expect(call(name, {}, auth)).rejects.toThrow(ActionForbiddenError);
      }
    }
  });
  test('slot conflicts recheck the proposed target before comparing retry payloads', async () => {
    const writer = await grant('first', ['graph:write']);
    const container_id = await create();
    const original = await create();
    const proposed = await create();
    const key = { container_id, slot_key: 'main' };
    await call('resolver_slot_upsert', { ...op(), ...key, target_entity_id: original });
    const input = { ...op(), ...key, target_entity_id: proposed, base_revision: 2 };
    const retry = (target_entity_id: string) =>
      call('resolver_slot_upsert', { ...input, target_entity_id }, writer);
    const conflict = { ...key, scope: 'global', status: 'conflict', current_revision: 1 };
    expect(await retry(proposed)).toEqual(conflict);
    expect(await retry(proposed)).toEqual(conflict);
    await call('entity_update', { ...op(), entity_id: proposed, base_revision: 1, is_secret: true });
    for (const target of [proposed, original])
      await expect(retry(target)).rejects.toThrow(ActionForbiddenError);
  });
  test('conditional writes cannot distinguish missing records from secret records', async () => {
    const reader = await grant('first', ['graph:write']);
    const a = await create();
    const b = await create();
    await apply({});
    for (const [name, input] of [
      ['trait_set', { entity_id: a, trait_name, data: null }],
      ['edge_upsert', { source_id: a, target_id: b, relation_type: 'owns' }],
      ['resolver_slot_upsert', { container_id: a, slot_key: 'main', target_entity_id: b }],
    ] as const) {
      const conditional = { ...input, base_revision: 2 };
      const absent = await call(name, { ...conditional, ...op() }, reader);
      expect(absent.status).toBe('not_found');
      expect(absent).not.toHaveProperty('current_revision');
      await call(name, { ...input, ...op(), is_secret: true });
      expect(await call(name, { ...conditional, ...op() }, reader)).toEqual(absent);
      expect(await call(name, { ...input, ...op() }, reader)).toEqual(absent);
      expect(await call(name, { ...conditional, ...op() })).toMatchObject({
        status: 'conflict',
        current_revision: 1,
      });
    }
  });
  test('live visibility is rechecked on replay and before scoped upserts', async () => {
    const reader = await grant('first', ['graph:read', 'graph:write', 'schema:write']);
    const a = await create(),
      b = await create(),
      context = await create();
    const scope = 'entity:' + context;
    await apply({ type: ['string', 'null'] });
    const set = { ...op(), entity_id: a, trait_name, scope, data: null };
    const edge = { ...op(), source_id: a, target_id: b, relation_type: 'defined_by', scope };
    const slot = { ...op(), container_id: a, slot_key: 'main', target_entity_id: b, scope };
    const writes = [
      ['trait_set', set],
      ['edge_upsert', edge],
      ['resolver_slot_upsert', slot],
    ] as const;
    for (const [name, input] of writes) {
      const receipt = await call(name, input);
      expect(await call(name, input, reader)).toEqual(receipt);
      expect(await call(name, { ...input, ...op(), base_revision: 5 })).toMatchObject({
        status: 'conflict',
        current_revision: 1,
      });
      expect(await call(name, { ...input, ...op(), base_revision: 1 })).toMatchObject({ revision: 2 });
    }
    const batch = { entity_ids: [a, b], scopes: [scope], include_edges: true, include_resolver_slots: true };
    expect(await call('graph_batch_read', batch, reader)).toMatchObject({
      entities: [
        {
          traits: [{ data: null }],
          outgoing_edges: [{ target_id: b }],
          resolver_slots: [{ slot_key: 'main' }],
        },
        { incoming_edges: [{ source_id: a }] },
      ],
    });
    const report = { ...op(), trait_name, schema: { type: 'number' } };
    expect(await call('schema_apply', report, reader)).toMatchObject({
      incompatible_traits: [{ entity_id: a, scope }],
    });
    await call('entity_update', { ...op(), entity_id: context, base_revision: 1, is_secret: true });
    await expect(call('schema_apply', report, reader)).rejects.toThrow(ActionForbiddenError);
    for (const [name, input] of writes) {
      await expect(call(name, input, reader)).rejects.toThrow(ActionForbiddenError);
      expect(await call(name, { ...input, ...op() }, reader)).toMatchObject({ status: 'not_found' });
    }
    expect(await call('graph_batch_read', batch, reader)).toMatchObject({
      entities: [{ traits: [], outgoing_edges: [], resolver_slots: [] }, { incoming_edges: [] }],
    });
    expect(await call('graph_search', { scopes: [scope] }, reader)).toEqual({ matches: [] });
    expect(await call('graph_search', { scopes: [scope] })).toMatchObject({
      matches: [{ data: null, schema_status: 'needs_repair' }],
    });
  });
});
