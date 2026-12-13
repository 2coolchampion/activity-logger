import type { Client } from 'pg';
import { test, expect } from 'vitest';
import { syncActionRegistry, executeAction, graphScopes, type ActionAuthContext } from '../src/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { PostgresActionStore, withPgClient } from '../src/postgres/index.ts';

async function journal(db: Client) {
  const store = new PostgresActionStore(db);
  const auth: ActionAuthContext = {
    ...(await store.ensureTenantForOwner('owner')),
    actorId: 'owner',
    transport: 'ui',
    connection: { id: 'ui', label: 'test', ownerLabel: null, clientName: 'web' },
    revokedAtMs: null,
    expiresAtMs: null,
    excludedEntityIds: [],
    scopes: graphScopes,
  };
  await store.upsertConnectionPolicy(auth);
  const restricted = { ...auth, scopes: ['graph:read', 'graph:write'] };
  const call = (name: string, input: unknown, caller = auth) =>
    executeAction(syncActionRegistry, name, input, caller, store);
  return { db, store, auth, restricted, call };
}

function containerTest(name: string, run: (fixture: Awaited<ReturnType<typeof journal>>) => Promise<void>) {
  test(name, () =>
    withPgClient(
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
      async (db) => {
        const schema = 'hybrid_' + crypto.randomUUID().replaceAll('-', '');
        try {
          await runCoreMigrations(db, { schema });
          await db.query('SET search_path TO ' + schema);
          await run(await journal(db));
        } finally {
          await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        }
      },
    ),
  );
}

const op = () => ({ operation_id: crypto.randomUUID() });
containerTest(
  'canonical links, repeated scopes, hidden paths and real cycles',
  async ({ call, restricted }) => {
    const create = async (is_secret = false) =>
      String((await call('entity_create', { ...op(), is_secret })).entity_id);
    const a = await create(),
      b = await create(),
      c = await create(),
      hidden = await create(true);
    const link = (consumer_id: string, target_id: string, scope = 'global') =>
      call('container_transclude', { ...op(), consumer_id, target_id, scope });
    expect(await link(a, b)).toMatchObject({ status: 'transcluded', canonical_entity_id: b });
    expect(await link(b, a)).toMatchObject({ status: 'cycle_detected', cycle_path: [b, a, b] });
    expect(await link(a, a)).toMatchObject({ status: 'cycle_detected', cycle_path: [a, a] });
    await link(b, c);
    expect(await link(a, b, 'client:web')).toMatchObject({ canonical_entity_id: c });
    const resolved = await call('container_resolve', { container_id: a });
    expect(resolved.transclusions).toMatchObject([{ canonical_entity_id: c }, { canonical_entity_id: c }]);
    await link(hidden, c);
    expect(
      await call('container_transclude', { ...op(), consumer_id: a, target_id: hidden }, restricted),
    ).toMatchObject({ status: 'not_found' });
    expect(JSON.stringify(await call('container_backlinks', { entity_id: c }, restricted))).not.toContain(
      hidden,
    );
    expect(await call('container_backlinks', { entity_id: hidden, streamer_mode: true })).toEqual({
      status: 'not_found',
      entity_id: hidden,
    });
  },
);
async function promoted(call: Awaited<ReturnType<typeof journal>>['call']) {
  const create = async (is_secret = false) =>
    String((await call('entity_create', { ...op(), is_secret })).entity_id);
  const parent = await create(),
    view = await create(),
    second = await create(),
    hidden = await create(true);
  const patch = (entity_id: string, base_revision: number, text: string) =>
    call('text_patch', { ...op(), entity_id, base_revision, start_utf16: 0, end_utf16: 0, text });
  await patch(parent, 0, 'local aΩb end');
  const promote = async (
    entity_id: string,
    base_revision: number,
    start_utf16: number,
    end_utf16: number,
    is_secret = false,
  ) =>
    String(
      (
        await call('text_promote', {
          ...op(),
          entity_id,
          start_utf16,
          end_utf16,
          base_revision,
          is_secret,
          label: is_secret ? 'private' : 'rule',
        })
      ).span_entity_id,
    );
  const secret = await promote(parent, 1, 7, 8, true),
    keep = await promote(parent, 2, 6, 9),
    drop = await promote(parent, 3, 10, 13);
  const link = (consumer_id: string, target_id: string) =>
    call('container_transclude', { ...op(), consumer_id, target_id });
  await link(view, keep);
  return { parent, view, second, hidden, secret, keep, drop, link, patch, promote };
}
containerTest(
  'anchored previews, reciprocal links and independent forks preserve privacy',
  async ({ call, restricted }) => {
    const { parent, view, second, keep, link, patch, promote } = await promoted(call);
    await patch(view, 0, 'other');
    const child = await promote(view, 1, 0, 2);
    expect(await link(parent, child)).toMatchObject({ status: 'transcluded' });
    const resolve = () => call('container_resolve', { container_id: view }, restricted);
    expect(await resolve()).toMatchObject({ transclusions: [{ plain_text: 'a[REDACTED]b' }] });
    const fork = { ...op(), consumer_id: view, target_id: keep, detach: true };
    expect(await call('container_fork', fork, restricted)).toMatchObject({ status: 'not_found' });
    const { entity_id } = await call('container_fork', fork);
    expect(entity_id).not.toBe(keep);
    expect(await resolve()).toMatchObject({
      transclusions: [{ canonical_entity_id: entity_id, plain_text: 'a[REDACTED]b' }],
    });
    await patch(parent, 4, 'changed ');
    expect(await call('text_read', { entity_id })).toMatchObject({ plain_text: 'aΩb', revision: 1 });
    await patch(String(entity_id), 1, 'copy ');
    expect(await call('text_read', { entity_id: parent })).toMatchObject({
      plain_text: 'changed local aΩb end',
    });
    const full = await call('container_fork', { ...op(), target_id: parent });
    expect(await call('text_read', { entity_id: full.entity_id }, restricted)).toMatchObject({
      plain_text: 'changed local a[REDACTED]b end',
    });
    await link(second, parent);
  },
);
containerTest(
  'retirement rechecks all references, atomically detaches and invalidates and replays',
  async ({ db, call, auth, restricted, store }) => {
    const { parent, view, second, secret, hidden, keep, drop, link } = await promoted(call);
    const target = { container_id: parent };
    const archive = (entity_id: string, as = auth) =>
      call('entity_delete', { ...op(), base_revision: 1, entity_id }, as);
    await expect(archive(parent)).rejects.toMatchObject({ status: 409 });
    await expect(archive(keep)).rejects.toMatchObject({ status: 409 });
    await link(hidden, drop);
    await expect(archive(drop, restricted)).rejects.toMatchObject({ status: 404 });
    await call('resolver_slot_upsert', {
      ...op(),
      container_id: view,
      target_entity_id: drop,
      slot_key: 'rule',
    });
    await link(second, parent);
    const check = () => call('container_deletion_impact', target);
    const before = await check();
    expect(before).toMatchObject({
      status: 'inspected',
      base_revision: 1,
      direct_consumers: [{ consumer_id: second }],
    });
    expect(before.impacted_items).toHaveLength(2);
    expect(await check()).toEqual(before);
    for (const caller of [auth, restricted]) {
      const streamer_mode = caller === auth;
      const report = await call('container_deletion_impact', { ...target, streamer_mode }, caller);
      const refs = await call(
        'container_backlinks',
        { entity_id: parent, include_owned_spans: true, streamer_mode },
        caller,
      );
      expect(refs.backlinks).toHaveLength(3);
      expect(JSON.stringify([refs, report])).not.toMatch(
        new RegExp([secret, hidden, 'Ω', 'private', 'snapshot'].join('|')),
      );
    }
    const commit = {
      ...target,
      ...op(),
      base_revision: 1,
      impact_token: before.impact_token,
      decisions: [{ entity_id: keep, action: 'keep_standalone' }],
      default_decision: 'invalidate_everywhere',
    };
    for (const caller of [restricted, { ...auth, excludedEntityIds: [hidden] }]) {
      await expect(call('container_retire', commit, caller)).rejects.toMatchObject({ status: 403 });
      await expect(
        call('container_retire', { ...commit, container_id: crypto.randomUUID() }, caller),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(call('container_retire', { ...commit, default_decision: undefined })).rejects.toMatchObject({
      status: 400,
    });
    expect(await call('container_retire', { ...commit, base_revision: 2 })).toMatchObject({
      status: 'conflict',
    });
    await link(hidden, keep);
    expect(await call('container_retire', commit)).toMatchObject({ status: 'stale_impact' });
    expect(store.syncSeq).toBeUndefined();
    expect(
      (await db.query('SELECT * FROM action_operations WHERE operation_id=$1', [commit.operation_id]))
        .rowCount,
    ).toBe(0);
    expect(
      (await db.query('SELECT * FROM sync_log WHERE operation_id=$1', [commit.operation_id])).rowCount,
    ).toBe(0);
    const fresh = { ...commit, impact_token: (await check()).impact_token };
    const result = await call('container_retire', fresh);
    expect(result).toMatchObject({ status: 'retired', kept_standalone: [keep] });
    expect(await call('container_retire', fresh)).toEqual(result);
    await expect(call('container_retire', fresh, restricted)).rejects.toMatchObject({ status: 403 });
    expect(await call('text_read', { entity_id: keep }, restricted)).toMatchObject({
      plain_text: 'a[REDACTED]b',
    });
    expect(await call('text_read', { entity_id: keep })).toMatchObject({ plain_text: 'aΩb', revision: 1 });
    expect(await call('entity_get', { entity_id: drop })).toMatchObject({ status: 'not_found' });
    expect(await call('container_resolve', { container_id: view })).toMatchObject({
      transclusions: [{ canonical_entity_id: keep }],
      invalidations: [{ target_entity_id: drop }],
    });
    expect(await call('container_resolve', { container_id: second })).toMatchObject({
      transclusions: [{ canonical_entity_id: parent, invalidated: true, plain_text: '' }],
    });
    expect((await db.query('SELECT * FROM consumer_invalidations')).rowCount).toBe(3);
    for (const table of ['entity_text_spans', 'entity_text_streams'])
      expect((await db.query('SELECT * FROM ' + table + ' WHERE entity_id=$1', [parent])).rowCount).toBe(0);
    expect(
      (await db.query("SELECT * FROM edges WHERE source_id=$1 AND relation_type='contains_span'", [parent]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await db.query(
          "SELECT * FROM sync_log WHERE operation_id=$1 AND record_kind='text_stream' AND entity_id=$2",
          [commit.operation_id, keep],
        )
      ).rowCount,
    ).toBe(1);
    expect(JSON.stringify(await store.pullSync(restricted, { afterSeq: 0 }))).not.toContain('Ω');
  },
);

containerTest(
  'secret forwarding paths, recursive includes and removed backlinks fail closed',
  async ({ call, restricted, db, store, auth }) => {
    const create = async (is_secret = false) =>
      String((await call('entity_create', { ...op(), is_secret })).entity_id);
    const a = await create(),
      b = await create(),
      via = await create(true),
      leaf = await create();
    const include = (source_id: string, target_id: string) =>
      call('edge_upsert', { ...op(), source_id, target_id, relation_type: 'includes' });
    await include(b, via);
    await include(via, leaf);
    const request = { consumer_id: a, target_id: b };
    expect(await call('container_transclude', { ...op(), ...request }, restricted)).toMatchObject({
      status: 'not_found',
    });
    expect(await call('container_transclude', { ...op(), ...request })).toMatchObject({
      canonical_entity_id: leaf,
      is_secret: true,
    });
    expect(await call('container_resolve', { container_id: a, streamer_mode: true })).toMatchObject({
      transclusions: [],
    });
    await include(leaf, b);
    expect(await call('container_resolve', { container_id: b })).toMatchObject({
      cycle_path: [b, via, leaf, b],
    });
    expect(JSON.stringify(await call('container_resolve', { container_id: b }, restricted))).not.toContain(
      via,
    );
    const check = () => call('container_deletion_impact', { container_id: leaf });
    const before = await check();
    await call('edge_delete', {
      ...op(),
      source_id: a,
      target_id: leaf,
      relation_type: 'transcludes',
      base_revision: 1,
    });
    const retire = { ...op(), container_id: leaf, base_revision: 1, impact_token: before.impact_token };
    expect(await call('container_retire', retire)).toMatchObject({ status: 'stale_impact' });
    expect((await check()).impact_token).not.toBe(before.impact_token);
    await store.transaction(async () => {
      await db.query('SET LOCAL enable_seqscan = off');
      const plan = await db.query(
        'EXPLAIN (FORMAT JSON) SELECT source_id FROM edges WHERE tenant_id=$1 AND target_id=ANY($2::uuid[])',
        [auth.tenantId, [leaf]],
      );
      expect(JSON.stringify(plan.rows)).toContain('edges_reverse_lookup');
    });
  },
);

containerTest(
  'batch detach of private prose preserves each child policy and protects the inherited text',
  async ({ call, restricted }) => {
    const { parent, keep, drop } = await promoted(call);
    await call('entity_update', { ...op(), entity_id: parent, is_secret: true, base_revision: 1 });
    expect(await call('container_backlinks', { entity_id: keep }, restricted)).toMatchObject({
      status: 'not_found',
    });
    const target = { container_id: parent };
    const { impact_token, base_revision } = await call('container_deletion_impact', target);
    expect(
      await call('container_retire', {
        ...op(),
        ...target,
        impact_token,
        base_revision,
        default_decision: 'keep_standalone',
      }),
    ).toMatchObject({ status: 'retired' });
    for (const entity_id of [keep, drop]) {
      expect(await call('entity_get', { entity_id })).toMatchObject({ is_secret: false });
      expect(await call('text_read', { entity_id }, restricted)).toMatchObject({
        plain_text: '[REDACTED]',
        spans: [],
      });
    }
  },
);

containerTest('preview digests ignore hidden consumers and cannot authorize retirement', async ({ call, auth, restricted }) => {
  const { parent, hidden, keep, link } = await promoted(call);
  const target = { container_id: parent };
  const preview = () => call('container_deletion_impact', target, restricted);
  const excluded = () => call('container_deletion_impact', target, { ...auth, excludedEntityIds: [hidden] });
  const scoped = await excluded();
  const before = await preview();
  await link(hidden, keep);
  expect(await excluded()).toEqual(scoped);
  expect(await preview()).toEqual(before);
  const masked = await call('container_deletion_impact', { ...target, streamer_mode: true });
  expect(masked).toEqual(before);
  expect(await call('container_retire', {
    ...op(), ...target, impact_token: masked.impact_token, base_revision: 1, default_decision: 'invalidate_everywhere',
  })).toMatchObject({ status: 'stale_impact' });
  expect(await call('text_read', { entity_id: parent })).toMatchObject({ plain_text: 'local aΩb end' });
});

containerTest('ordinary edge actions cannot forge, modify or remove promotion ownership', async ({ call }) => {
  const { parent, keep, second } = await promoted(call);
  for (const name of ['edge_create', 'edge_upsert', 'edge_update', 'edge_delete']) {
    const update = name === 'edge_update' || name === 'edge_delete';
    await expect(call(name, {
      ...op(), relation_type: 'contains_span', source_id: parent, target_id: update ? keep : second,
      ...(update && { base_revision: 1 }),
    })).rejects.toMatchObject({ status: 400 });
  }
});

containerTest('legacy duplicate ownership prevents either cascade', async ({ db, call, auth }) => {
  const { parent, second, keep } = await promoted(call);
  await db.query("INSERT INTO edges(tenant_id,source_id,target_id,relation_type) VALUES($1,$2,$3,'contains_span')",
    [auth.tenantId, second, keep]);
  for (const container_id of [parent, second]) {
    const { impact_token } = await call('container_deletion_impact', { container_id });
    await expect(call('container_retire', {
      ...op(), container_id, impact_token, base_revision: 1, default_decision: 'invalidate_everywhere',
    })).rejects.toMatchObject({ status: 409 });
  }
  expect(await call('entity_get', { entity_id: keep })).not.toMatchObject({ status: 'not_found' });
});

containerTest('ordinary archive rejects unreferenced children and direct Resolver Slots', async ({ call }) => {
  const { second, view, patch, promote } = await promoted(call);
  await patch(second, 0, 'child');
  await promote(second, 1, 0, 5);
  const target = String((await call('entity_create', op())).entity_id);
  const prose = String((await call('entity_create', op())).entity_id);
  await patch(prose, 0, 'only local text');
  await call('resolver_slot_upsert', { ...op(), container_id: view, target_entity_id: target, slot_key: 'focus' });
  for (const entity_id of [second, target, prose])
    await expect(call('entity_delete', { ...op(), entity_id, base_revision: 1 })).rejects.toMatchObject({ status: 409 });
  expect(await call('container_deletion_impact', { container_id: target })).toMatchObject({
    direct_consumers: [{ consumer_id: view, slot_key: 'focus' }],
  });
});

containerTest('source stream edits expire a complete impact even at the same entity revision', async ({ call }) => {
  const { parent, patch } = await promoted(call);
  const target = { container_id: parent };
  const { impact_token, base_revision } = await call('container_deletion_impact', target);
  await patch(parent, 4, 'new ');
  expect(await call('container_retire', {
    ...op(), ...target, impact_token, base_revision, default_decision: 'invalidate_everywhere',
  })).toMatchObject({ status: 'stale_impact' });
});
