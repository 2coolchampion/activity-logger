import { z } from 'zod';
import {
  ActionForbiddenError,
  defineAction,
  type ActionContext,
  type ActionAuthContext,
  type ReplayMeta,
} from './contract.ts';
import { operation_id, write, canReadSecrets } from './entities.ts';
import { read, revision, scopeKey, jsonObject, lockVisible } from './shared.ts';
import { projection } from './text-streams.ts';

const id = z.uuid().toLowerCase();
const container_id = id,
  entity_id = id;
const streamer_mode = z.boolean().default(false);
const scope = scopeKey.default('global');
const inspect = z.strictObject({ container_id, streamer_mode });
const missing = z.strictObject({ status: z.literal('not_found'), container_id });
const pair = { consumer_id: id, target_id: id };
const link = z.strictObject({
  ...pair,
  operation_id,
  scope,
  props: jsonObject.default({}),
  sort_order: z.int32().default(0),
  is_secret: z.boolean().optional(),
});
const fork = z.strictObject({
  target_id: id,
  consumer_id: id.optional(),
  detach: z.boolean().default(false),
  operation_id,
  scope,
});
const absent = z.strictObject({ status: z.literal('not_found'), target_id: id });
const backlinks = z.strictObject({
  entity_id,
  include_owned_spans: z.boolean().default(false),
  streamer_mode,
});
const decision = z.enum(['keep_standalone', 'invalidate_everywhere']);
const retire = z.strictObject({
  container_id,
  operation_id,
  impact_token: z.string().regex(/^[a-f0-9]{64}$/),
  base_revision: revision,
  decisions: z.array(z.strictObject({ entity_id, action: decision })).default([]),
  default_decision: decision.optional(),
});
const reference = z.strictObject({
  ...pair,
  relation_type: z.string(),
  scope: scopeKey,
  edge_id: id.nullable(),
  slot_key: z.string().nullable(),
  is_secret: z.boolean(),
});
const impact = {
  impacted_items: z.array(
    z.strictObject({ entity_id, is_secret: z.boolean(), consumers: z.array(reference) }),
  ),
  direct_consumers: z.array(reference),
};
const invalidation = z.strictObject({
  target_entity_id: id,
  reason: z.enum(['container_retired', 'invalidate_everywhere']),
  is_secret: z.boolean(),
});
const transclusion = z.strictObject({
  canonical_entity_id: id,
  via_entity_id: id,
  edge_id: id,
  is_transclusion: z.literal(true),
  is_secret: z.boolean(),
  invalidated: z.boolean(),
  ...projection.pick({ plain_text: true, redacted: true, spans: true }).shape,
});
const meta = { type: 'object' } as const;
const linked = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...pair,
      status: z.literal('transcluded'),
      canonical_entity_id: id,
      edge_id: id,
      scope: scopeKey,
      revision,
      is_secret: z.boolean(),
    }),
    z.strictObject({ ...pair, status: z.literal('cycle_detected'), cycle_path: z.array(id) }),
    absent.extend({ consumer_id: id }),
  ])
  .meta(meta);
const resolved = z
  .discriminatedUnion('status', [
    missing,
    z.strictObject({
      status: z.literal('resolved'),
      container_id,
      transclusions: z.array(transclusion),
      invalidations: z.array(invalidation),
      cycle_path: z.array(id).optional(),
    }),
  ])
  .meta(meta);
const forked = z
  .discriminatedUnion('status', [
    absent,
    z.strictObject({
      status: z.literal('forked'),
      target_id: id,
      entity_id,
      is_secret: z.boolean(),
      edge_id: id.optional(),
    }),
  ])
  .meta(meta);
const incoming = z
  .discriminatedUnion('status', [
    z.strictObject({ status: z.literal('not_found'), entity_id }),
    z.strictObject({ status: z.literal('found'), entity_id, backlinks: z.array(reference) }),
  ])
  .meta(meta);
const inspected = z
  .discriminatedUnion('status', [
    missing,
    z.strictObject({
      status: z.literal('inspected'),
      container_id,
      base_revision: revision,
      impact_token: z.string(),
      ...impact,
    }),
  ])
  .meta(meta);
const retired = z
  .discriminatedUnion('status', [
    missing,
    z.strictObject({ status: z.literal('conflict'), container_id, current_revision: revision }),
    z.strictObject({
      status: z.literal('stale_impact'),
      container_id,
      current_impact_token: z.string(),
      ...impact,
    }),
    z.strictObject({
      status: z.literal('retired'),
      container_id,
      revision,
      kept_standalone: z.array(id),
      invalidated: z.array(id),
    }),
  ])
  .meta(meta);

type Method<I extends z.ZodType, O extends z.ZodType> = (
  auth: ActionAuthContext,
  input: z.output<I>,
) => Promise<z.output<O>>;
export interface ContainerActionStore {
  transclude: Method<typeof link, typeof linked>;
  resolve: Method<typeof inspect, typeof resolved>;
  fork: Method<typeof fork, typeof forked>;
  backlinks: Method<typeof backlinks, typeof incoming>;
  impact: Method<typeof inspect, typeof inspected>;
  retire: Method<typeof retire, typeof retired>;
}
export type ContainerReference = z.output<typeof reference>;
export type ContainerResolution = z.output<typeof resolved>;
export type DeletionImpact = z.output<typeof inspected>;
export type RetirementResult = z.output<typeof retired>;
function containers(ctx: ActionContext) {
  if (!ctx.store.containers) throw new ActionForbiddenError();
  return ctx.store.containers;
}
export function requireRetirementAccess(auth: ActionAuthContext) {
  if (!canReadSecrets(auth.scopes) || auth.excludedEntityIds.length) throw new ActionForbiddenError();
}
const mutation = { ...write, secretScope: 'graph:read-secret', compoundMutation: true } as const;
async function replay(_receipt: unknown, ctx: ActionContext, meta?: ReplayMeta | null) {
  if (!meta?.entityIds?.length || (meta.sawSecret && !canReadSecrets(ctx.auth.scopes))) return false;
  return lockVisible(ctx.auth, ctx.store, 'global', ...meta.entityIds);
}
export const containerActionModule = {
  id: 'containers',
  actions: [
    defineAction({
      ...mutation,
      name: 'container_transclude',
      description: 'Link a consumer to a canonical Entity.',
      inputSchema: link,
      outputSchema: linked,
      async handler(input, ctx) {
        const result = await containers(ctx).transclude(ctx.auth, input);
        if (result.status === 'transcluded')
          ctx.replayMeta = {
            entityIds: [input.consumer_id, input.target_id, result.canonical_entity_id],
            sawSecret: result.is_secret,
          };
        return result;
      },
      async canReplay(receipt, ctx, meta) {
        if (receipt.status !== 'transcluded' || !(await replay(receipt, ctx, meta))) return false;
        const key = {
          source_id: receipt.consumer_id,
          target_id: receipt.canonical_entity_id,
          scope: receipt.scope,
          relation_type: 'transcludes',
        };
        const current = await ctx.store.edges.current(ctx.auth, key);
        return (
          !!current &&
          (!current.is_secret || canReadSecrets(ctx.auth.scopes)) &&
          lockVisible(ctx.auth, ctx.store, key.scope)
        );
      },
    }),
    defineAction({
      ...read,
      name: 'container_resolve',
      description: 'Resolve visible transclusions and flagged targets.',
      inputSchema: inspect,
      outputSchema: resolved,
      handler: (i, c) => containers(c).resolve(c.auth, i),
    }),
    defineAction({
      ...mutation,
      name: 'container_fork',
      description: 'Copy an Entity or anchored range into an independent Entity.',
      inputSchema: fork,
      outputSchema: forked,
      canReplay: replay,
      async handler(input, ctx) {
        const result = await containers(ctx).fork(ctx.auth, input);
        if (result.status === 'forked')
          ctx.replayMeta = {
            entityIds: [result.entity_id, input.target_id, ...(input.consumer_id ? [input.consumer_id] : [])],
            sawSecret: result.is_secret || canReadSecrets(ctx.auth.scopes),
          };
        return result;
      },
    }),
    defineAction({
      ...read,
      name: 'container_backlinks',
      description: 'List visible incoming Edges and Resolver Slots.',
      inputSchema: backlinks,
      outputSchema: incoming,
      handler: (i, c) => containers(c).backlinks(c.auth, i),
    }),
    defineAction({
      ...read,
      name: 'container_deletion_impact',
      description: 'Inspect external references before retiring a Container.',
      inputSchema: inspect,
      outputSchema: inspected,
      handler: (i, c) => containers(c).impact(c.auth, i),
    }),
    defineAction({
      ...mutation,
      name: 'container_retire',
      description: 'Retire a Container after reviewing affected consumers.',
      inputSchema: retire,
      outputSchema: retired,
      annotations: { ...write.annotations, destructiveHint: true },
      authorizeCaller: requireRetirementAccess,
      async canReplay(_receipt, { auth }) {
        requireRetirementAccess(auth);
        return true;
      },
      handler: (i, c) => containers(c).retire(c.auth, i),
    }),
  ],
} as const;
