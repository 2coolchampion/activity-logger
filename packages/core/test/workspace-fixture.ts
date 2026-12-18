import { Client } from 'pg';
import { expect, type TestContext } from 'vitest';
import {
  syncActionRegistry, executeAction, graphScopes, workspaceSchemas, defaultVerifierSpecs,
  type WorkspaceKind, type ActionAuthContext,
} from '../src/index.ts';
import { PostgresActionStore } from '../src/postgres/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';

export const op = () => ({ operation_id: crypto.randomUUID() });
export async function workspaceFixture(ctx: TestContext) {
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
  return { store, auth, call, create, verifiers, document };
}
