import { satisfiesScopes } from '../scopes.ts';
import { z } from 'zod';
import { validateJsonSchemaDefinition, validateAgainstJsonSchema } from '../schema-validator.ts';
import {
  ActionValidationError,
  defineAction,
  type ActionAuthContext,
  type ActionContext,
  type ReplayMeta,
} from './contract.ts';
import { operation_id, write, timestamp, canReadSecrets } from './entities.ts';
import { traitName, jsonObject, policy, read, revision, scopeKey } from './shared.ts';
import type { ActionModule } from './registry.ts';

const attribution = {
  actor_id: z.string(),
  connection_id: z.string(),
  client_name: z.string(),
  connection_label: z.string(),
  created_at: timestamp,
};
const definition = { schema: jsonObject, sync_policy: policy, description: z.string().nullable() };
const active = z.strictObject({
  trait_name: traitName,
  active_version: revision,
  ...definition,
  updated_at: timestamp,
  updated_by_actor_id: z.string(),
  updated_by_connection_id: z.string(),
});
const listed = active.extend({
  versions: z.array(z.strictObject({ ...attribution, ...definition, version: revision })).optional(),
  audit: z
    .array(
      z.strictObject({
        ...attribution,
        audit_id: z.uuid(),
        event_type: z.enum(['apply', 'rollback']),
        from_version: revision.nullable(),
        to_version: revision,
        reason: z.string().nullable(),
      }),
    )
    .optional(),
});
const outputSchema = active.extend({
  incompatible_report_omitted: z.boolean(),
  incompatible_truncated: z.boolean(),
  incompatible_traits: z.array(
    z.strictObject({
      entity_id: z.uuid(),
      scope: scopeKey,
      schema_version: revision,
      is_secret: z.boolean(),
    }),
  ),
});
const common = { operation_id, trait_name: traitName, reason: z.string().optional() };
const applyInput = z.strictObject({
  ...common,
  schema: jsonObject,
  base_version: z.int32().nonnegative().optional(),
  sync_policy: policy.default('eager'),
  description: z.string().optional(),
});
const rollbackInput = z.strictObject({ ...common, target_version: z.int32().positive() });
const listInput = z.strictObject({
  trait_name: traitName.optional(),
  include_history: z.boolean().optional(),
  include_audit: z.boolean().optional(),
});
type Change = z.output<typeof applyInput> | z.output<typeof rollbackInput>;
export interface SchemaActionStore {
  schemas: {
    candidates(
      auth: ActionAuthContext,
      name: string,
      includeData: boolean,
    ): Promise<
      { entity_id: string; scope: string; schema_version: number; is_secret: boolean; data: unknown }[]
    >;
    change(auth: ActionAuthContext, input: Change): Promise<z.output<typeof active>>;
    list(tenant: string, input: z.output<typeof listInput>): Promise<z.output<typeof listed>[]>;
  };
}
const mutate = {
  ...write,
  requiredScopes: ['schema:write'],
  outputSchema,
  async canReplay(
    receipt: z.output<typeof outputSchema>,
    { auth, store }: ActionContext,
    meta?: ReplayMeta | null,
  ) {
    if (receipt.incompatible_report_omitted) return true;
    if (!satisfiesScopes(auth.scopes, ['graph:read'])) return false;
    if (meta?.sawSecret && !canReadSecrets(auth.scopes)) return false;
    if (!receipt.incompatible_traits.length) return true;
    const rows = await store.schemas.candidates(auth, receipt.trait_name, false);
    const keys = new Set(rows.map((r) => r.entity_id + '/' + r.scope));
    return receipt.incompatible_traits.every(
      (t) => (!t.is_secret || canReadSecrets(auth.scopes)) && keys.has(t.entity_id + '/' + t.scope),
    );
  },
  async handler(input: Change, ctx: ActionContext) {
    const { auth, store } = ctx;
    if ('schema' in input && !validateJsonSchemaDefinition(input.schema).valid)
      throw new ActionValidationError();
    const schema = await store.schemas.change(auth, input);
    if (!satisfiesScopes(auth.scopes, ['graph:read']))
      return {
        ...schema,
        incompatible_traits: [],
        incompatible_report_omitted: true,
        incompatible_truncated: false,
      };
    const rows = await store.schemas.candidates(auth, input.trait_name, true);
    // Even the extra row can disclose a secret through the truncation flag.
    ctx.replayMeta = { sawSecret: rows.some((row) => row.is_secret) };
    const incompatible_traits = rows
      .slice(0, 500)
      .filter((r) => !validateAgainstJsonSchema(schema.schema, r.data).valid)
      .map(({ entity_id, scope, schema_version, is_secret }) => ({
        entity_id,
        scope,
        schema_version,
        is_secret,
      }));
    return {
      ...schema,
      incompatible_traits,
      incompatible_report_omitted: false,
      incompatible_truncated: rows.length > 500,
    };
  },
} as const;
const apply = defineAction({
  ...mutate,
  name: 'schema_apply',
  description: 'Publish a new Trait schema version.',
  inputSchema: applyInput,
});
const rollback = defineAction({
  ...mutate,
  name: 'schema_rollback',
  description: 'Reactivate an earlier schema without changing Trait values.',
  inputSchema: rollbackInput,
});
const list = defineAction({
  ...read,
  name: 'schema_list',
  description: 'List active Trait schemas and optional version and audit history.',
  inputSchema: listInput,
  outputSchema: z.strictObject({ schemas: z.array(listed) }),
  async handler(input, { auth, store }) {
    return { schemas: await store.schemas.list(auth.tenantId, input) };
  },
});
export const schemaActionModule = {
  id: 'schemas',
  actions: [apply, rollback, list],
} as const satisfies ActionModule;
