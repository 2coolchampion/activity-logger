import { Client } from 'pg';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  actionRegistry,
  listAuthorizedActions,
  phase2ActionModule,
  syncActionRegistry,
  WorkspaceValidationError,
  executeAction,
  graphScopes,
  workspaceSchemas,
  defaultVerifierSpecs,
  defaultKeymapConfig,
  type WorkspaceKind,
  type ActionAuthContext,
} from '../src/index.ts';
import { PostgresActionStore } from '../src/postgres/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';

test('workspace reads require graph:read and validate UUID cursors, page bounds and Goal selection', () => {
  const names = ['workspace_choices', 'workspace_list', 'workspace_validate'];
  const reads = listAuthorizedActions(syncActionRegistry, ['graph:read']);
  expect(reads.filter((a) => a.name.startsWith('workspace_')).map((a) => a.name)).toEqual(names);
  for (const name of names) {
    const action = syncActionRegistry.get(name)!;
    expect(phase2ActionModule.actions).toContain(action);
    expect(action.requiredScopes).toEqual(['graph:read']);
  }
  const list = syncActionRegistry.get('workspace_list')!.inputSchema;
  expect(list.safeParse({ kind: 'goal-members', limit: 1 }).success).toBe(false);
  expect(list.safeParse({ kind: 'goal-members', goal_id: crypto.randomUUID(), limit: 25 }).success).toBe(
    true,
  );
  for (const extra of [{ limit: 0 }, { limit: 26 }, { after: 'x' }])
    expect(list.safeParse({ kind: '#goal', limit: 1, ...extra }).success).toBe(false);
});

test('workspace write diagnostics never echo unrecognized codes or arbitrary paths', () => {
  expect(new WorkspaceValidationError('PRIVATE', 'bindings[0].private').message).toBe('INVALID_RECORD at $');
  expect(new WorkspaceValidationError('UNKNOWN_ACTION', 'bindings[0].action').message).toBe(
    'UNKNOWN_ACTION at bindings[0].action',
  );
});

const op = () => ({ operation_id: crypto.randomUUID() });
const keymap = '#keymap-config';
const goal = { v: 1, title: 'Travel', icon: 'project' };
describe('workspace graph', () => {
  let store: PostgresActionStore, auth: ActionAuthContext;
  const call = (name: string, input: unknown, caller = auth) =>
    executeAction(syncActionRegistry, name, input, caller, store);
  const create = async () => String((await call('entity_create', op())).entity_id);
  const verifiers = new Map<WorkspaceKind, string>();
  async function document(trait_name: WorkspaceKind, data: unknown) {
    const entity_id = await create();
    await call('edge_create', {
      ...op(),
      source_id: entity_id,
      target_id: verifiers.get(trait_name),
      relation_type: 'verified_by',
      props: { contract: 1 },
    });
    const input = { ...op(), entity_id, trait_name, data };
    expect(await call('trait_put', input)).toMatchObject({ status: 'set', revision: 1 });
    return input;
  }
  beforeEach(async (ctx) => {
    const schema = 'workspace_' + crypto.randomUUID().replaceAll('-', '');
    const db = new Client({
      connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
    });
    await db.connect();
    ctx.onTestFinished(async () => {
      try {
        await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await db.end();
      }
    });
    await runCoreMigrations(db, { schema });
    await db.query('SET search_path TO ' + schema);
    store = new PostgresActionStore(db, { enabled: () => true });
    auth = {
      ...(await store.ensureTenantForOwner('workspace')),
      actorId: 'owner',
      transport: 'ui',
      scopes: graphScopes,
      excludedEntityIds: [],
      expiresAtMs: null,
      revokedAtMs: null,
      connection: { id: 'test', clientName: 'UI', label: 'test', ownerLabel: null },
    };
    await store.upsertConnectionPolicy(auth);
    for (const [trait_name, schema] of Object.entries({ ...workspaceSchemas, '#secret': {}, '#tag': {} }))
      await call('schema_apply', { ...op(), trait_name, schema, base_version: 0, sync_policy: 'eager' });
    for (const data of Object.values(defaultVerifierSpecs)) {
      const entity_id = await create();
      await call('trait_put', { ...op(), entity_id, trait_name: '#verifier-spec', data });
      verifiers.set(data.target, entity_id);
    }
  });

  test('projects linked global documents at one sequence and pages eligible choices', async () => {
    const docs = {
      [keymap]: defaultKeymapConfig,
      '#goal': goal,
      '#condition': { v: 1, title: 'If warm' },
      '#component-doc': {
        v: 1,
        componentId: 'status.pill',
        title: 'Status',
        why: 'Connection',
        states: [],
        actions: ['status.open'],
      },
      '#feature-lesson': {
        v: 1,
        slug: 'peek',
        title: 'Peek',
        summary: 'Preview a result.',
        released: '2026-10-02',
        group: 'component',
        components: ['search.result'],
        flow: 'search',
        order: 1,
        kind: 'demo',
        defaultMode: 'active',
        fixture: 'search',
        steps: [
          {
            target: 'search.result',
            action: 'result.peek',
            input: 'key',
            prompt: 'Peek',
            expect: 'peek.opened',
          },
        ],
      },
    };
    for (const [name, data] of Object.entries(docs)) {
      const kind = name as WorkspaceKind;
      const { entity_id } = await document(kind, data);
      expect(await call('workspace_validate', { entity_id, trait_name: kind, data })).toEqual({
        valid: true,
        diagnostics: [],
      });
      expect(await call('workspace_list', { kind })).toMatchObject({
        records: [
          {
            entity_id,
            trait_name: kind,
            data,
            revision: 1,
            schema_status: 'compatible',
            verifier_id: verifiers.get(kind),
            verifier_revision: 1,
            link_revision: 1,
          },
        ],
        next: null,
        seq: expect.any(Number),
      });
    }
    const other = { ...auth, ...(await store.ensureTenantForOwner('other')) };
    await store.upsertConnectionPolicy(other);
    expect(await call('workspace_list', { kind: keymap }, other)).toMatchObject({ records: [], seq: 0 });
    const ids = [await create(), await create()].sort();
    const first = await call('workspace_choices', { query: '', limit: 1 });
    expect(first).toMatchObject({ records: [{ entity_id: ids[0] }], next: ids[0] });
    expect(await call('workspace_choices', { query: '', after: first.next, limit: 1 })).toMatchObject({
      records: [{ entity_id: ids[1] }],
      next: null,
      seq: first.seq,
    });
    expect((await call('workspace_list', { kind: '#verifier-spec' })).records).toHaveLength(5);
  });

  test('both write transports enforce linked rules, meta-schema, positive revisions and stale bases', async () => {
    const { entity_id } = await document(keymap, defaultKeymapConfig);
    const binding = { id: 'one', action: 'palette.actions', keys: ['Alt+J'], when: '' };
    const input = { entity_id, trait_name: keymap, data: defaultKeymapConfig };
    const unknown = {
      ...input,
      data: { ...input.data, bindings: [{ ...binding, action: 'private.action' }] },
    };
    const overlap = { ...input, data: { ...input.data, bindings: [binding, { ...binding, id: 'two' }] } };
    expect(await call('workspace_validate', unknown)).toMatchObject({
      valid: false,
      diagnostics: [{ code: 'UNKNOWN_ACTION', path: 'bindings[0].action' }],
    });
    for (const name of ['trait_set', 'trait_put']) {
      await expect(call(name, { ...op(), ...unknown, base_revision: 1 })).rejects.toMatchObject({
        status: 400,
        message: 'UNKNOWN_ACTION at bindings[0].action',
      });
      await expect(call(name, { ...op(), ...overlap, base_revision: 1 })).rejects.toThrow('OVERLAP');
      await expect(
        call(name, {
          ...op(),
          entity_id: verifiers.get(keymap),
          trait_name: '#verifier-spec',
          data: { ...defaultVerifierSpecs[keymap], schema: { pattern: 'private' } },
          base_revision: 1,
        }),
      ).rejects.toThrow('INVALID_SCHEMA');
    }
    await expect(call('trait_set', { ...op(), ...input })).rejects.toThrow('BASE_REVISION_REQUIRED');
    await expect(call('trait_put', { ...op(), ...input })).rejects.toMatchObject({ status: 409 });
    expect(await call('trait_set', { ...op(), ...input, base_revision: 1 })).toMatchObject({ revision: 2 });
    expect(await call('trait_set', { ...op(), ...input, base_revision: 1 })).toMatchObject({
      status: 'conflict',
    });
    await expect(call('trait_put', { ...op(), ...input, base_revision: 1 })).rejects.toMatchObject({
      status: 409,
    });
    await expect(call('trait_put', { ...op(), ...input, entity_id: await create() })).rejects.toMatchObject({
      status: 404,
    });
    await call('trait_set', {
      ...op(),
      entity_id: verifiers.get(keymap),
      trait_name: '#verifier-spec',
      data: { ...defaultVerifierSpecs[keymap], schema: { properties: { bindings: { maxItems: 0 } } } },
      base_revision: 1,
    });
    expect(await call('workspace_list', { kind: keymap })).toMatchObject({
      records: [{ schema_status: 'needs_repair', verifier_revision: 2 }],
    });
    await expect(call('trait_set', { ...op(), ...input, base_revision: 2 })).rejects.toThrow(
      'SCHEMA_MISMATCH',
    );
  });

  test('Goal connectors require scoped memberships, reject cycles and protect incident links', async () => {
    const g = (await document('#goal', goal)).entity_id;
    const child = (await document('#goal', { ...goal, title: 'Child' })).entity_id;
    const jacket = await create();
    const member = (source_id: string, target_id: string) => ({
      source_id,
      target_id,
      relation_type: 'goal_member',
      scope: 'entity:' + source_id,
      props: { v: 1, x: 5, y: -3 },
    });
    const edge = (input: object) => call('edge_upsert', { ...op(), ...input });
    await expect(edge(member(g, g))).rejects.toThrow('INVALID_EDGE');
    await expect(edge({ ...member(g, child), scope: 'global' })).rejects.toThrow('INVALID_EDGE');
    await expect(edge({ ...member(g, child), props: { v: 1, x: 100001, y: 0 } })).rejects.toThrow(
      'INVALID_EDGE',
    );
    await edge(member(g, child));
    await expect(edge(member(g, child))).rejects.toThrow('BASE_REVISION_REQUIRED');
    await expect(edge(member(child, g))).rejects.toThrow('GOAL_CYCLE');
    const link = {
      source_id: child,
      target_id: jacket,
      relation_type: 'goal_link',
      scope: 'entity:' + g,
      props: { v: 1, label: 'Pack', condition: 'If warm' },
    };
    await expect(edge(link)).rejects.toThrow('MISSING_MEMBER');
    await call('edge_create', { ...op(), ...member(g, jacket) });
    await expect(edge({ ...link, target_id: child })).rejects.toThrow('INVALID_EDGE');
    await expect(edge({ ...link, props: { ...link.props, label: '' } })).rejects.toThrow('INVALID_EDGE');
    await edge(link);
    await expect(call('edge_update', { ...op(), ...link, props: {}, base_revision: 1 })).rejects.toThrow(
      'INVALID_EDGE',
    );
    const listing = { kind: 'goal-members', goal_id: g };
    const [first, second] = [child, jacket].sort();
    const partial = await call('workspace_list', { ...listing, limit: 1 });
    expect(partial).toMatchObject({ records: [{ target_id: first }], next: first });
    expect(await call('workspace_list', { ...listing, limit: 1, after: partial.next })).toMatchObject({
      records: [{ target_id: second }],
      next: null,
      seq: partial.seq,
    });
    expect((await call('workspace_list', listing)).records).toContainEqual(
      expect.objectContaining({
        target_id: child,
        links: [expect.objectContaining(link)],
      }),
    );
    expect(await call('workspace_list', listing, { ...auth, excludedEntityIds: [jacket] })).toMatchObject({
      records: [{ target_id: child, links: [] }],
    });
    const remove = ({ props: _, ...key }: typeof link | ReturnType<typeof member>) =>
      call('edge_delete', { ...op(), ...key, base_revision: 1 });
    await expect(remove(member(g, jacket))).rejects.toThrow('INCIDENT_LINK');
    await remove(link);
    await remove(member(g, jacket));
    expect(await call('workspace_list', listing)).toMatchObject({
      records: [{ target_id: child, links: [] }],
    });
  });

  test('ordinary traits treat documents behind an excluded verifier as missing', async () => {
    const { entity_id } = await document(keymap, defaultKeymapConfig);
    const excluded = { ...auth, excludedEntityIds: [verifiers.get(keymap)!] };
    const tag = { trait_name: '#tag', data: {} };
    for (const id of [crypto.randomUUID(), entity_id]) {
      expect(await call('trait_set', { ...op(), entity_id: id, ...tag }, excluded)).toEqual({
        status: 'not_found', entity_id: id, trait_name: '#tag', scope: 'global',
      });
      await expect(call('trait_put', { ...op(), entity_id: id, ...tag }, excluded)).rejects.toMatchObject({
        status: 404, message: 'Not found.',
      });
    }
    const input = { entity_id, ...tag };
    expect(await call('trait_put', { ...op(), ...input })).toMatchObject({ revision: 1 });
    await expect(call('trait_put', { ...op(), ...input }, excluded)).rejects.toMatchObject({
      status: 404, message: 'Not found.',
    });
  });

  test('non-strict entity_update returns the missing receipt for a hidden document', async () => {
    const { entity_id } = await document(keymap, defaultKeymapConfig);
    const excluded = { ...auth, excludedEntityIds: [verifiers.get(keymap)!] };
    for (const id of [crypto.randomUUID(), entity_id]) {
      const input = { ...op(), entity_id: id, base_revision: 1, sync_policy: 'lazy' };
      expect(await executeAction(actionRegistry, 'entity_update', input, excluded, store)).toEqual({
        status: 'not_found', entity_id: id,
      });
    }
  });

  test('a hidden verifier masks its dependents before reads, retries and conflicts', async () => {
    const original = await document(keymap, defaultKeymapConfig);
    const verifier = verifiers.get(keymap)!;
    const { operation_id: _, ...candidate } = original;
    const missing = await call('workspace_validate', { ...candidate, entity_id: crypto.randomUUID() });
    expect(missing).toMatchObject({ valid: false, diagnostics: [{ code: 'NOT_FOUND' }] });
    await expect(
      call('trait_set', { ...op(), ...candidate, base_revision: 1 }, { ...auth, scopes: ['graph:write'] }),
    ).rejects.toMatchObject({ status: 403 });
    const excluded = { ...auth, excludedEntityIds: [verifier] };
    expect(await call('workspace_validate', candidate, excluded)).toEqual(missing);
    expect(await call('workspace_list', { kind: keymap }, excluded)).toMatchObject({ records: [] });
    const before = await call('workspace_list', { kind: keymap });
    await call('trait_set', { ...op(), entity_id: verifier, trait_name: '#secret', data: {} });
    expect(await call('workspace_validate', candidate)).toEqual(missing);
    expect(await call('workspace_list', { kind: keymap })).toMatchObject({ records: [] });
    expect(await call('graph_search', { trait_name: keymap })).toEqual({ matches: [] });
    expect(JSON.stringify(await call('edge_traverse', { entity_id: original.entity_id }))).not.toContain(
      verifier,
    );
    for (const request of [original, { ...original, ...op(), base_revision: 999 }])
      await expect(call('trait_put', request)).rejects.toMatchObject({ status: 404, message: 'Not found.' });
    for (const afterSeq of [0, Number(before.seq)]) {
      const sync = await store.pullSync(auth, { afterSeq });
      expect(sync.mode).toBe('snapshot');
      expect(JSON.stringify(sync)).not.toContain(original.entity_id);
      expect(JSON.stringify(sync)).not.toContain(verifier);
    }
  });

  test('secret Spans and denied scopes remove candidates before the limit', async () => {
    const hidden = await create();
    await call('text_patch', {
      ...op(),
      entity_id: hidden,
      base_revision: 0,
      start_utf16: 0,
      end_utf16: 0,
      text: 'Private',
    });
    await call('text_promote', {
      ...op(),
      entity_id: hidden,
      base_revision: 1,
      start_utf16: 0,
      end_utf16: 7,
      label: '#secret',
    });
    const g = (await document('#goal', goal)).entity_id;
    const target_id = await create();
    await call('edge_create', {
      ...op(),
      source_id: g,
      target_id,
      scope: 'entity:' + g,
      relation_type: 'goal_member',
      props: { v: 1, x: 1, y: 1 },
    });
    const visible = await create();
    await call('text_patch', {
      ...op(),
      entity_id: visible,
      base_revision: 0,
      start_utf16: 0,
      end_utf16: 0,
      text: 'Jacket\nMore text',
    });
    expect(await call('workspace_choices', { query: 'JACK' })).toMatchObject({
      records: [{ entity_id: visible, kind: 'text', title: 'Jacket' }],
    });
    const caller = { ...auth, excludedEntityIds: [g] };
    expect(await call('workspace_choices', { query: '', limit: 1 }, caller)).toMatchObject({
      records: [{ entity_id: visible }],
      next: null,
    });
    expect(
      await call('edge_traverse', { entity_id: target_id, scopes: ['entity:' + g] }, caller),
    ).toMatchObject({ edges: [] });
  });
});
