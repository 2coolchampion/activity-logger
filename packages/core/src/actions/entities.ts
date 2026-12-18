import { z } from 'zod';
import { satisfiesScopes } from '../scopes.ts';
import { ActionForbiddenError, defineAction, type ActionAuthContext } from './contract.ts';
import type { ActionModule } from './registry.ts';

export const timestamp = z.iso.datetime({ offset: true });
const metadata = z.strictObject({
  sync_policy: z.enum(['eager', 'lazy']),
  verified_at: timestamp.nullable(),
  stale_after: timestamp.nullable(),
  source_sensor_id: z.string().max(256).nullable(),
  is_secret: z.boolean(),
});
export const entity = metadata.extend({
  entity_id: z.uuid(),
  revision: z.int().positive(),
  created_at: timestamp,
  updated_at: timestamp,
});
const provenance = z.strictObject({
  actor_id: z.string(),
  connection_id: z.string(),
  client_name: z.string(),
  connection_label: z.string(),
  transport: z.enum(['ui', 'http', 'cli', 'mcp']),
});
export const operation_id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const missing = z.strictObject({ status: z.literal('not_found'), entity_id: z.uuid() });
const changes = metadata.partial();
export type Entity = z.output<typeof entity>;
export type EntityChanges = z.output<typeof changes>;

export interface EntityActionStore {
  insertEntity(tenant: string, values: EntityChanges): Promise<Entity>;
  findEntity(tenant: string, id: string, lock: boolean, auth?: ActionAuthContext): Promise<Entity | undefined>;
  updateEntity(tenant: string, id: string, revision: number, values: EntityChanges): Promise<Entity>;
}

export function canReadSecrets(scopes: readonly string[]) {
  return satisfiesScopes(scopes, ['graph:read', 'graph:read-secret']);
}

export function visible(auth: ActionAuthContext, record: Entity | undefined): record is Entity {
  return (
    !!record &&
    !auth.excludedEntityIds.some((id) => id.toLowerCase() === record.entity_id.toLowerCase()) &&
    (!record.is_secret || canReadSecrets(auth.scopes))
  );
}

function attribution({ actorId, transport, connection }: ActionAuthContext) {
  return {
    actor_id: actorId,
    transport,
    connection_id: connection.id,
    client_name: connection.clientName,
    connection_label: connection.label,
  };
}

export const write = {
  requiredScopes: ['graph:write'],
  sensitivity: 'secret-aware',
  idempotency: 'operation_id',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

const create = defineAction({
  ...write,
  name: 'entity_create',
  description: 'Create an Entity with optional metadata.',
  inputSchema: changes.extend({ operation_id }),
  outputSchema: entity.extend({ status: z.literal('created'), provenance }),
  async canReplay(receipt, { auth, store }) {
    return visible(auth, receipt) && visible(auth, await store.findEntity(auth.tenantId, receipt.entity_id, true, auth));
  },
  async handler(input, { auth, store }) {
    if (input.is_secret && !canReadSecrets(auth.scopes)) throw new ActionForbiddenError();
    const record = await store.insertEntity(auth.tenantId, input);
    return { ...record, status: 'created' as const, provenance: attribution(auth) };
  },
});

const get = defineAction({
  name: 'entity_get',
  description: 'Read one Entity by ID.',
  requiredScopes: ['graph:read'],
  secretScope: 'graph:read-secret',
  sensitivity: 'secret-aware',
  idempotency: 'none',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.strictObject({ entity_id: z.uuid() }),
  outputSchema: z
    .discriminatedUnion('status', [entity.extend({ status: z.literal('found') }), missing])
    .meta({ type: 'object' }),
  async handler({ entity_id }, { auth, store }) {
    const record = await store.findEntity(auth.tenantId, entity_id, false, auth);
    return visible(auth, record)
      ? { ...record, status: 'found' as const }
      : { status: 'not_found' as const, entity_id };
  },
});

const update = defineAction({
  ...write,
  name: 'entity_update',
  description: 'Update Entity metadata at a known revision.',
  inputSchema: changes.extend({ operation_id, entity_id: z.uuid(), base_revision: z.int().positive() }),
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({
        status: z.literal('updated'),
        entity_id: z.uuid(),
        revision: z.int().positive(),
        provenance,
      }),
      missing,
      z.strictObject({ status: z.literal('conflict'), entity_id: z.uuid(), current_revision: z.int().positive() }),
    ])
    .meta({ type: 'object' }),
  async canReplay(receipt, { auth, store }) {
    const current = await store.findEntity(auth.tenantId, receipt.entity_id, true, auth);
    return current ? visible(auth, current) : receipt.status === 'not_found';
  },
  async handler(input, { auth, store }) {
    if (input.is_secret && !canReadSecrets(auth.scopes)) throw new ActionForbiddenError();
    const { entity_id, base_revision } = input;
    const current = await store.findEntity(auth.tenantId, entity_id, true, auth);
    if (!visible(auth, current)) return { status: 'not_found' as const, entity_id };
    if (current.revision !== base_revision) {
      return { status: 'conflict' as const, entity_id, current_revision: current.revision };
    }
    const record = await store.updateEntity(auth.tenantId, entity_id, base_revision, input);
    return { entity_id, revision: record.revision, status: 'updated' as const, provenance: attribution(auth) };
  },
});

export const entityActionModule = {
  id: 'entities',
  actions: [create, get, update],
} as const satisfies ActionModule;
