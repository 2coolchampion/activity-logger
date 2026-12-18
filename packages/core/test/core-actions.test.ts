import { Client } from 'pg';
import { beforeEach, describe, expect, test } from 'vitest';
import { runCli } from '../src/cli/index.ts';
import {
  ActionAuthError,
  ActionConflictError,
  ActionForbiddenError,
  ActionValidationError,
  actionRegistry,
  listAuthorizedActions,
  executeAction,
  type ActionAuthContext,
} from '../src/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { PostgresActionStore, withPgClient } from '../src/postgres/index.ts';

test('discovery is deterministic and legacy permissions never grant graph access', () => {
  const names = (...scopes: string[]) => listAuthorizedActions(actionRegistry, scopes).map((a) => a.name);
  expect(names('ui:control')).toEqual(['focus_ui_entities']);
  expect(names('ui:context')).toEqual([]);
  expect(names('graph:read','ui:context')).toEqual([...names('graph:read'), 'get_ui_context'].sort());
  expect(names('notes:synced-write', 'notes:synced-query', 'offline_access')).toEqual([]);
  expect(names('graph:read-secret', 'graph:write')).toEqual([]);
  expect(names('graph:read', 'notes:read')).toEqual([]);
  expect(names('graph:read')).toEqual(['candy_status', 'container_backlinks', 'container_deletion_impact', 'container_resolve', 'edge_traverse', 'entity_get', 'graph_batch_read', 'graph_search', 'hybrid_search', 'media_read', 'recommend', 'resolver_slot_list', 'schema_list', 'source_get', 'source_list', 'text_read', 'text_search', 'trait_list', 'view_compile', 'view_preview_diff', 'workspace_choices', 'workspace_list', 'workspace_validate']);
  expect(names('graph:write', 'graph:read')).toEqual(['candy_configure', 'candy_generate', 'candy_propose', 'candy_rollback', 'candy_set', 'candy_status', 'container_backlinks', 'container_deletion_impact', 'container_fork', 'container_resolve', 'container_retire', 'container_transclude', 'edge_traverse', 'edge_upsert', 'enrichment_retry', 'entity_create', 'entity_get', 'entity_update', 'graph_batch_read', 'graph_search', 'hybrid_search', 'import_chat', 'import_text', 'media_read', 'recommend', 'resolver_slot_list', 'resolver_slot_upsert', 'schema_list', 'source_get', 'source_list', 'text_patch', 'text_promote', 'text_read', 'text_search', 'trait_list', 'trait_set', 'view_compile', 'view_preview_diff', 'workspace_choices', 'workspace_list', 'workspace_validate']);
});

const connectionString = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('concurrent first Worker sign-ins bind the same tenant', async () => {
  const schema = 'test_' + crypto.randomUUID().replaceAll('-', '');
  await withPgClient(connectionString, async (first) => {
    try {
      await runCoreMigrations(first, { schema });
      await withPgClient(connectionString, async (second) => {
        const clients = [first, second] as const;
        await Promise.all(clients.map((client) => client.query('SET search_path TO ' + schema)));
        const bind = (client: Client) =>
          new PostgresActionStore(client).transaction((tx) => tx.bindWorkerOwner('owner'));
        const [a, b] = await Promise.all([bind(first), bind(second)]);
        expect(a.tenantId).toBeTruthy();
        expect(b.tenantId).toBe(a.tenantId);
      });
    } finally {
      await first.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    }
  });
});

describe('Postgres Entity actions', () => {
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
    owner = await grant('first', ['graph:read', 'graph:read-secret', 'graph:write']);
  });
  test('recursive action inputs fail validation before Zod can overflow or strip keys', async () => {
    const auth = await grant('first', ['graph:write', 'schema:write']);
    const entity_id = (await call('entity_create', { operation_id: 'entity' })).entity_id;
    const trait_name = 'test';
    await call('schema_apply', { operation_id: 'define', trait_name, schema: {} }, auth);
    for (const data of [
      JSON.parse('['.repeat(3000) + '0' + ']'.repeat(3000)),
      JSON.parse('{"__proto__":{"x":1}}'),
      Array(10000).fill(null),
    ]) {
      const input = { operation_id: crypto.randomUUID(), trait_name };
      await expect(call('trait_set', { ...input, entity_id, data }, auth)).rejects.toThrow(ActionValidationError);
      await expect(call('schema_apply', { ...input, schema: { properties: data } }, auth))
        .rejects.toThrow(ActionValidationError);
    }
  });
  test('one operation survives retries across transports, never bypassing policy or epoch checks', async () => {
    const input = { operation_id: 'create', sync_policy: 'lazy' };
    const created = await call('entity_create', input);
    expect(created).toMatchObject({ revision: 1, status: 'created', provenance: { transport: 'ui' } });
    expect(
      await call('entity_create', { sync_policy: 'lazy', operation_id: 'create' }, { ...owner, transport: 'mcp' }),
    ).toEqual(created);
    expect((await db.query('SELECT * FROM action_operations')).rowCount).toBe(1);
    expect((await db.query('SELECT * FROM entities')).rowCount).toBe(1);
    await expect(call('entity_create', { operation_id: 'create' })).rejects.toThrow(ActionConflictError);
    await expect(call('entity_create', { ...input, actor_id: 'forged' })).rejects.toThrow(ActionValidationError);
    await expect(call('entity_create', input, { ...owner, expiresAtMs: 0 })).rejects.toThrow(ActionAuthError);
    await store.upsertConnectionPolicy({ ...owner, expiresAtMs: Date.now() - 10000 });
    await expect(call('entity_create', input)).rejects.toThrow(ActionAuthError);
    await store.upsertConnectionPolicy({ ...owner, scopes: ['graph:read'] });
    await expect(call('entity_create', input)).rejects.toThrow(ActionForbiddenError);
    await store.revokeConnectionPolicy(owner.tenantId, owner.connection.id);
    await expect(call('entity_create', input)).rejects.toThrow(ActionAuthError);
    const old = await grant('first', owner.scopes.slice());
    const rotated = await store.rotateTenantOwner(owner.tenantId, 'rotated');
    expect(rotated.credentialEpoch).toBe(2);
    await expect(call('entity_create', input, old)).rejects.toThrow(ActionAuthError);
    const fresh = await grant('rotated', owner.scopes.slice());
    expect(fresh.tenantId).toBe(owner.tenantId);
    expect(await call('entity_get', { entity_id: created.entity_id }, fresh)).toMatchObject({ status: 'found' });
  });
  test('a failed audit insert rolls back the entire mutation', async () => {
    await db.query("ALTER TABLE action_operations ADD CHECK (operation_id <> 'rollback')");
    await expect(call('entity_create', { operation_id: 'rollback' })).rejects.toMatchObject({ code: '23514' });
    expect((await db.query('SELECT 1 FROM entities')).rowCount).toBe(0);
  });

  test('marking an Entity secret requires secret access and authorized creates replay unchanged', async () => {
    const writer = await grant('first', ['graph:write']);
    const input = { operation_id: 'secret', is_secret: true };
    await expect(call('entity_create', input, writer)).rejects.toThrow(ActionForbiddenError);
    const { entity_id } = await call('entity_create', { operation_id: 'public' }, writer);
    const update = { operation_id: 'hide', entity_id, base_revision: 1, is_secret: true };
    await expect(call('entity_update', update, writer)).rejects.toThrow(ActionForbiddenError);
    expect(await call('entity_update', update)).toMatchObject({ status: 'updated' });
    const created = await call('entity_create', input);
    expect(created).toMatchObject({ status: 'created', is_secret: true });
    expect(await call('entity_create', input)).toEqual(created);
  });

  test('losing secret access hides payload equality on both create and update retries', async () => {
    const create = { operation_id: 'create', is_secret: true };
    const { entity_id } = await call('entity_create', create);
    const update = { operation_id: 'update', entity_id, base_revision: 1, sync_policy: 'lazy' };
    await call('entity_update', update);
    await store.upsertConnectionPolicy({ ...owner, scopes: ['graph:read', 'graph:write'] });
    for (const [name, input] of [['entity_create', create], ['entity_update', update]] as const) {
      for (const retry of [input, { ...input, sync_policy: 'eager' }]) {
        await expect(call(name, retry)).rejects.toEqual(new ActionForbiddenError());
      }
    }
  });

  test('hidden Entities stay missing before revision checks and during receipt replay', async () => {
    const { entity_id } = await call('entity_create', { operation_id: 'create', is_secret: true });
    const update = { entity_id, operation_id: 'update', base_revision: 1, sync_policy: 'lazy' };
    const missing = { status: 'not_found', entity_id };
    const limited = await grant('first', ['graph:read', 'graph:write']);
    const other = await grant('other', owner.scopes.slice());
    const excluded = await grant('first', owner.scopes.slice(), [String(entity_id)]);
    for (const auth of [limited, other, excluded]) {
      expect(await call('entity_get', { entity_id }, auth)).toEqual(missing);
      expect(
        await call('entity_update', { ...update, is_secret: false, operation_id: crypto.randomUUID() }, auth),
      ).toEqual(missing);
    }
    expect(await call('entity_get', { entity_id })).toMatchObject({
      status: 'found',
      revision: 1,
      is_secret: true,
    });
    expect(await call('entity_update', update)).toMatchObject({ status: 'updated', revision: 2 });
    for (const auth of [limited, excluded]) {
      await expect(call('entity_update', update, auth)).rejects.toThrow(ActionForbiddenError);
    }
    expect(await call('entity_update', { ...update, operation_id: 'again' }, limited)).toEqual(missing);
    expect(await call('entity_update', { ...update, operation_id: 'stale' })).toEqual({
      status: 'conflict',
      entity_id,
      current_revision: 2,
    });
    for (const scopes of [['graph:read-secret'], ['notes:synced-query', 'notes:synced-write', 'offline_access']]) {
      await expect(call('entity_get', { entity_id }, { ...owner, scopes })).rejects.toThrow(ActionForbiddenError);
    }
  });
});

test('CLI uses authenticated discovery and emits validated JSON or a safe error', async () => {
  const lines: string[] = [];
  const entity_id = crypto.randomUUID();
  const deps = {
    baseUrl: 'https://example.test',
    token: 'credential',
    stdout: (line: string) => lines.push(line),
    stderr: (line: string) => lines.push(line),
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer credential');
      return Response.json(
        String(url).endsWith('/actions') ? { actions: [] } : { status: 'not_found', entity_id },
      );
    },
  };
  expect(await runCli(['discover'], deps)).toBe(0);
  expect(await runCli(['invoke', 'entity_get', '--input', JSON.stringify({ entity_id })], deps)).toBe(0);
  expect(JSON.parse(lines[1]!)).toEqual({ status: 'not_found', entity_id });
  expect(await runCli(['invoke', 'entity_get', '--input', 'private'], deps)).toBe(1);
  expect(JSON.parse(lines[2]!)).toHaveProperty('error');
  expect(lines[2]).not.toContain('private');
});
