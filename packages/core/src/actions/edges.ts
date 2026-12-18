import { z } from 'zod';
import { parseScopeKey } from '../scope-key.ts';
import { defineAction, type ActionAuthContext, type ActionContext, type ReplayMeta } from './contract.ts';
import { canReadSecrets, operation_id, visible, write } from './entities.ts';
import { jsonObject, layers, lockVisible, read, requireSecret, revision, scopeKey } from './shared.ts';
import type { ActionModule } from './registry.ts';

const relation = z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/);
const edgeKey = { source_id: z.uuid(), target_id: z.uuid(), relation_type: relation, scope: scopeKey };
const slotKey = {
  container_id: z.uuid(),
  slot_key: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),
  scope: scopeKey,
};
const metadata = { sort_order: z.int32(), is_secret: z.boolean(), revision };
export const edge = z.strictObject({ ...edgeKey, ...metadata, edge_id: z.uuid(), props: jsonObject });
export const slot = z.strictObject({
  ...slotKey,
  ...metadata,
  target_entity_id: z.uuid().nullable(),
  query_spec: jsonObject,
  fallback_text: z.string().nullable(),
});
const options = {
  operation_id,
  scope: scopeKey.default('global'),
  base_revision: revision.optional(),
  sort_order: z.int32().default(0),
  is_secret: z.boolean().optional(),
};
const edgeInput = z.strictObject({
  ...edgeKey,
  relation_type: relation.refine((name) => name !== 'contains_span', 'Reserved for Span promotion'),
  ...options,
  props: jsonObject.default({}),
});
const slotInput = z.strictObject({
  ...slotKey,
  ...options,
  target_entity_id: z.uuid().nullable().optional(),
  query_spec: jsonObject.default({}),
  fallback_text: z.string().nullable().optional(),
});
type EdgeKey = Pick<z.output<typeof edge>, keyof typeof edgeKey>;
type SlotKey = Pick<z.output<typeof slot>, keyof typeof slotKey>;
type LinkKey = EdgeKey | SlotKey;
type LinkInput = z.output<typeof edgeInput> | z.output<typeof slotInput>;
type Direction = 'incoming' | 'outgoing' | 'both';
export interface EdgeActionStore {
  edges: {
    current(
      auth: ActionAuthContext,
      key: LinkKey,
    ): Promise<{ revision: number; is_secret: boolean; target_visible: boolean } | undefined>;
    save(tenant: string, input: LinkInput, secret: boolean): Promise<{ revision: number; edge_id?: string }>;
    links(
      auth: ActionAuthContext,
      ids: string[],
      scopes: string[],
      direction: Direction,
      relations?: string[],
      skip?: string[],
      limit?: number,
    ): Promise<z.output<typeof edge>[]>;
    slots(auth: ActionAuthContext, ids: string[], scopes: string[]): Promise<z.output<typeof slot>[]>;
  };
}
const success = { status: z.literal('upserted'), revision, is_secret: z.boolean() };
const conflict = {
  status: z.literal('conflict'),
  current_revision: revision,
  is_secret: z.literal(true).optional(),
};
const missing = { status: z.literal('not_found') };

async function inspect(
  key: LinkKey,
  { auth, store }: ActionContext,
  ...targets: (string | null | undefined)[]
) {
  const ids = 'source_id' in key ? [key.source_id, key.target_id] : [key.container_id, ...targets];
  if (!(await lockVisible(auth, store, key.scope, ...ids))) return null;
  const current = await store.edges.current(auth, key);
  if (current && (!current.target_visible || (current.is_secret && !canReadSecrets(auth.scopes))))
    return null;
  return current;
}
async function canReplay(
  receipt: LinkKey & {
    status: string;
    is_secret?: boolean;
    target_entity_id?: string | null;
  },
  ctx: ActionContext,
  meta?: ReplayMeta | null,
) {
  if ('source_id' in receipt) await ctx.store.checkWorkspaceReplay?.(ctx.auth, receipt);
  const ids = meta?.entityIds ?? [];
  if ('container_id' in receipt && (!ids.length || meta?.slotKey !== receipt.slot_key)) return false;
  if (receipt.status === 'not_found')
    return !ids.length || lockVisible(ctx.auth, ctx.store, receipt.scope, ...ids);
  if (receipt.is_secret && !canReadSecrets(ctx.auth.scopes)) return false;
  const current = await inspect(receipt, ctx, receipt.target_entity_id, ...ids);
  return !!current;
}
async function upsert(input: LinkInput, ctx: ActionContext) {
  const current = await inspect(input, ctx, 'container_id' in input ? input.target_entity_id : null);
  if (current === null || (!current && input.base_revision))
    return { status: 'not_found' as const };
  requireSecret(ctx.auth, input.is_secret);
  if (current && input.base_revision !== undefined && input.base_revision !== current.revision)
    return {
      status: 'conflict' as const,
      current_revision: current.revision,
      ...((input.is_secret || current.is_secret) && { is_secret: true as const }),
    };
  if ('source_id' in input) await ctx.store.validateWorkspaceWrite?.(ctx.auth, input, !!current);
  const is_secret = input.is_secret ?? current?.is_secret ?? false;
  const record = await ctx.store.edges.save(ctx.auth.tenantId, input, is_secret);
  return { status: 'upserted' as const, is_secret, ...record };
}
const edgeUpsert = defineAction({
  ...write,
  name: 'edge_upsert',
  description: 'Store a typed directional Edge.',
  inputSchema: edgeInput,
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ ...edgeKey, ...success, edge_id: z.uuid() }),
      z.strictObject({ ...edgeKey, ...conflict }),
      z.strictObject({ ...edgeKey, ...missing }),
    ])
    .meta({ type: 'object' }),
  canReplay,
  async handler(input, ctx) {
    const { source_id, target_id, relation_type, scope } = input;
    const result = await upsert(input, ctx);
    const key = { source_id, target_id, relation_type, scope };
    return result.status === 'upserted'
      ? { ...key, ...result, edge_id: result.edge_id! }
      : { ...key, ...result };
  },
});
const slotUpsert = defineAction({
  ...write,
  name: 'resolver_slot_upsert',
  description: 'Store a declarative Resolver Slot without executing it.',
  inputSchema: slotInput,
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ ...slotKey, ...success, target_entity_id: z.uuid().nullable() }),
      z.strictObject({ ...slotKey, ...conflict }),
      z.strictObject({ ...slotKey, ...missing }),
    ])
    .meta({ type: 'object' }),
  canReplay,
  async handler(input, ctx) {
    const { container_id, slot_key, scope, target_entity_id } = input;
    const context = parseScopeKey(scope)!.entityId;
    ctx.replayMeta = {
      entityIds: [
        container_id,
        ...(context ? [context] : []),
        ...(target_entity_id ? [target_entity_id] : []),
      ],
      slotKey: slot_key,
    };
    const result = await upsert(input, ctx);
    const key = { container_id, slot_key, scope };
    return result.status === 'upserted'
      ? { ...key, ...result, target_entity_id: input.target_entity_id ?? null }
      : { ...key, ...result };
  },
});
const slotList = defineAction({
  ...read,
  name: 'resolver_slot_list',
  description: 'List visible Resolver Slots in a Container.',
  inputSchema: z.strictObject({
    container_id: z.uuid(),
    scopes: z.array(scopeKey).optional(),
    include_global: z.boolean().default(true),
  }),
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ status: z.literal('found'), container_id: z.uuid(), slots: z.array(slot) }),
      z.strictObject({ ...missing, container_id: z.uuid() }),
    ])
    .meta({ type: 'object' }),
  async handler(input, { auth, store }) {
    const { container_id } = input;
    if (!visible(auth, await store.findEntity(auth.tenantId, container_id, false, auth)))
      return { status: 'not_found' as const, container_id };
    return {
      status: 'found' as const,
      container_id,
      slots: await store.edges.slots(auth, [container_id], layers(input)),
    };
  },
});
const traverse = defineAction({
  ...read,
  name: 'edge_traverse',
  description: 'Follow visible Edges breadth first, including reverse backlinks.',
  inputSchema: z.strictObject({
    entity_id: z.uuid(),
    direction: z.enum(['outgoing', 'incoming', 'both']).default('outgoing'),
    relation_types: z.array(relation).optional(),
    scopes: z.array(scopeKey).optional(),
    max_depth: z.int().min(1).max(4).default(1),
    limit: z.int().min(1).max(100).default(50),
  }),
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ ...missing, entity_id: z.uuid() }),
      z.strictObject({
        status: z.literal('found'),
        entity_id: z.uuid(),
        edges: z.array(edge.extend({ depth: revision })),
      }),
    ])
    .meta({ type: 'object' }),
  async handler(
    { entity_id, direction, relation_types, scopes = ['global'], max_depth, limit },
    { auth, store },
  ) {
    if (!visible(auth, await store.findEntity(auth.tenantId, entity_id, false, auth)))
      return { status: 'not_found' as const, entity_id };
    const edges: (z.output<typeof edge> & { depth: number })[] = [];
    let frontier = [entity_id.toLowerCase()];
    const visited = new Set(frontier);
    for (let depth = 1; depth <= max_depth && frontier.length && edges.length < limit; depth++) {
      const rows = await store.edges.links(
        auth,
        frontier,
        scopes,
        direction,
        relation_types,
        edges.map((e) => e.edge_id),
        limit - edges.length,
      );
      frontier = [];
      for (const row of rows) {
        edges.push({ ...row, depth });
        for (const id of [row.source_id, row.target_id])
          if (!visited.has(id)) {
            visited.add(id);
            frontier.push(id);
          }
      }
    }
    return { status: 'found' as const, entity_id, edges };
  },
});
export const edgeActionModule = {
  id: 'edges',
  actions: [edgeUpsert, traverse, slotUpsert, slotList],
} as const satisfies ActionModule;
