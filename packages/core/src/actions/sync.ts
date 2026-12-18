import { z } from 'zod';
import { ActionForbiddenError, defineAction } from './contract.ts';
import { canReadSecrets, entityActionModule, operation_id, write } from './entities.ts';
import { traitActionModule } from './traits.ts';
import { edgeActionModule } from './edges.ts';
import { lockVisible, revision, scopeKey, traitName } from './shared.ts';

const [set] = traitActionModule.actions;
const [edge] = edgeActionModule.actions;
const [, , update] = entityActionModule.actions;
const base_revision = z.int().nonnegative().default(0);
const common = { operation_id, base_revision: revision };
const scope = scopeKey.default('global');
function remove<
  const Name extends 'entity_delete' | 'trait_delete' | 'edge_delete',
  Input extends z.ZodObject<z.core.$ZodShape, z.core.$strict>,
>(name: Name, inputSchema: Input) {
  return defineAction({
    ...write,
    name,
    inputSchema,
    strictRevision: true,
    description: 'Delete a visible graph record at its current revision.',
    annotations: { ...write.annotations, destructiveHint: true },
    outputSchema: z.strictObject({ status: z.literal('deleted'), revision }),
    async canReplay(_receipt, { auth, store }, meta) {
      if (!meta?.entityIds?.length || (meta.sawSecret && !canReadSecrets(auth.scopes))) return false;
      const ids = meta.entityIds;
      if (meta.workspace) await store.checkWorkspaceReplay?.(auth, {}, ids);
      if (auth.excludedEntityIds.some((id) => ids.includes(id.toLowerCase()))) return false;
      return name === 'entity_delete' || lockVisible(auth, store, 'global', ...ids);
    },
    async handler(input, ctx) {
      const { store, auth } = ctx;
      if (!store.deleteRecord) throw new ActionForbiddenError();
      await store.validateWorkspaceWrite?.(auth, input, true, true);
      const { revision, meta } = await store.deleteRecord(auth.tenantId, name, input, auth);
      ctx.replayMeta = meta;
      return { status: 'deleted' as const, revision };
    },
  });
}

const deleteEdgeInput = z.strictObject({
  ...common,
  source_id: z.uuid(),
  target_id: z.uuid(),
  relation_type: edge.inputSchema.shape.relation_type,
  scope,
});
export const legacyEdgeDelete = remove('edge_delete', deleteEdgeInput);
export const incidentLinks = z.array(z.strictObject({ edge_id: z.uuid(), revision }));

// Keep the original discovery and MCP receipts stable for T2/T3 clients.
export const syncActions = [
  { ...update, strictRevision: true },
  { ...set, name: 'trait_put', strictRevision: true, inputSchema: set.inputSchema.extend({ base_revision }) },
  {
    ...edge,
    name: 'edge_create',
    strictRevision: true,
    inputSchema: edge.inputSchema.extend({ base_revision: z.literal(0).default(0) }),
  },
  {
    ...edge,
    name: 'edge_update',
    strictRevision: true,
    inputSchema: edge.inputSchema.extend({ base_revision: revision }),
  },
  remove('entity_delete', z.strictObject({ ...common, entity_id: z.uuid() })),
  remove('trait_delete', z.strictObject({ ...common, entity_id: z.uuid(), trait_name: traitName, scope })),
  remove(
    'edge_delete',
    deleteEdgeInput.extend({ incident_links: incidentLinks.optional() })
      .refine(input => input.incident_links === undefined || input.relation_type === 'goal_member'),
  ),
] as const;
