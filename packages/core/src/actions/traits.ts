import { z } from 'zod';
import { computeFreshness } from '../scope-key.ts';
import { validateAgainstJsonSchema } from '../schema-validator.ts';
import { ActionValidationError, defineAction, type ActionAuthContext } from './contract.ts';
import { canReadSecrets, operation_id, timestamp, visible, write } from './entities.ts';
import {
  layers,
  lockVisible,
  policy,
  read,
  requireSecret,
  revision,
  scopeKey,
  selection,
  traitName,
} from './shared.ts';
import type { ActionModule } from './registry.ts';

const key = { entity_id: z.uuid(), trait_name: traitName, scope: scopeKey };
const sensor = z.strictObject({
  verified_at: timestamp.nullable(),
  stale_after: timestamp.nullable(),
  source_sensor_id: z.string().max(256).nullable(),
});
const inputSchema = z
  .strictObject({
    ...key,
    operation_id,
    scope: scopeKey.default('global'),
    data: z.json(),
    is_secret: z.boolean().optional(),
    base_revision: revision.optional(),
  })
  .extend(sensor.partial().shape);
const fields = { ...key, revision, schema_version: revision, is_secret: z.boolean() };
export const trait = z.strictObject({
  ...fields,
  data: z.json(),
  active_version: revision,
  sync_policy: policy,
  schema_status: z.enum(['compatible', 'needs_repair']),
  validation_errors: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
  freshness: z.strictObject({ ...sensor.shape, status: z.enum(['fresh', 'stale', 'unverified']) }),
});
export const composition = { traits: z.array(trait), lazy_omitted_traits: z.array(traitName) };
type Input = z.output<typeof inputSchema>;
type Key = Pick<Input, 'entity_id' | 'scope' | 'trait_name'>;
type Stored = Omit<z.output<typeof trait>, 'schema_status' | 'validation_errors' | 'freshness'> &
  z.output<typeof sensor> & { schema: unknown; protected_data: boolean };
export interface TraitQuery {
  entity_ids?: string[];
  trait_names?: string[];
  scopes?: string[];
  include_lazy: boolean;
  omit_lazy_rows?: boolean;
  data_contains?: unknown;
  text_query?: string;
  limit?: number;
}
export interface TraitActionStore {
  traits: {
    read(auth: ActionAuthContext, filter: TraitQuery): Promise<Stored[]>;
    current(tenant: string, key: Key): Promise<{ revision: number; is_secret: boolean } | undefined>;
    active(tenant: string, name: string): Promise<{ active_version: number; schema: unknown } | undefined>;
    save(tenant: string, input: Input, version: number, secret: boolean): Promise<number>;
  };
}

export function presentTrait(
  { verified_at, stale_after, source_sensor_id, schema, protected_data, ...row }: Stored,
  now: number,
): z.output<typeof trait> {
  const validation = validateAgainstJsonSchema(schema, row.data);
  return {
    ...row,
    freshness: computeFreshness(verified_at, stale_after, now, source_sensor_id),
    schema_status: validation.valid ? 'compatible' : 'needs_repair',
    ...(!validation.valid && { validation_errors: validation.errors }),
  };
}
export function compose(rows: Stored[], includeLazy: boolean, now: number) {
  const traits = [];
  const omitted = new Set<string>();
  for (const row of rows) {
    if (!includeLazy && row.sync_policy === 'lazy') {
      if (!row.protected_data) omitted.add(row.trait_name);
    } else traits.push(presentTrait(row, now));
  }
  return { traits, lazy_omitted_traits: [...omitted] };
}
const set = defineAction({
  ...write,
  name: 'trait_set',
  description: 'Set a scoped Trait using its active schema.',
  inputSchema,
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ ...fields, status: z.literal('set') }),
      z.strictObject({ ...key, status: z.literal('not_found') }),
      z.strictObject({
        ...key,
        status: z.literal('conflict'),
        current_revision: revision,
        is_secret: z.literal(true).optional(),
      }),
    ])
    .meta({ type: 'object' }),
  async canReplay(receipt, { auth, store }) {
    await store.checkWorkspaceReplay?.(auth, receipt);
    if (receipt.status === 'not_found') return true;
    if (!(await lockVisible(auth, store, receipt.scope, receipt.entity_id))) return false;
    const current = await store.traits.current(auth.tenantId, receipt);
    if ((receipt.is_secret || current?.is_secret) && !canReadSecrets(auth.scopes)) return false;
    return !!current;
  },
  async handler(input, { auth, store }) {
    const { entity_id, trait_name, scope } = input;
    const identity = { entity_id, trait_name, scope };
    const missing = { ...identity, status: 'not_found' as const };
    if (!(await lockVisible(auth, store, scope, entity_id))) return missing;
    const current = await store.traits.current(auth.tenantId, input);
    if (!current && input.base_revision) return missing;
    if (current?.is_secret && !canReadSecrets(auth.scopes)) return missing;
    requireSecret(auth, input.is_secret);
    if (current && input.base_revision !== undefined && input.base_revision !== current.revision)
      return {
        ...identity,
        status: 'conflict' as const,
        current_revision: current.revision,
        ...((input.is_secret || current.is_secret) && { is_secret: true as const }),
      };
    await store.validateWorkspaceWrite?.(auth, input, !!current);
    const active = await store.traits.active(auth.tenantId, trait_name);
    if (!active || !validateAgainstJsonSchema(active.schema, input.data).valid)
      throw new ActionValidationError();
    const is_secret = input.is_secret ?? current?.is_secret ?? false;
    const revision = await store.traits.save(auth.tenantId, input, active.active_version, is_secret);
    return {
      ...identity,
      status: 'set' as const,
      schema_version: active.active_version,
      revision,
      is_secret,
    };
  },
});
const list = defineAction({
  ...read,
  name: 'trait_list',
  description: 'Compose global and requested scoped Traits.',
  inputSchema: z.strictObject({
    entity_id: z.uuid(),
    ...selection,
    trait_names: z.array(traitName).optional(),
  }),
  outputSchema: z
    .discriminatedUnion('status', [
      z.strictObject({ status: z.literal('found'), entity_id: z.uuid(), ...composition }),
      z.strictObject({ status: z.literal('not_found'), entity_id: z.uuid() }),
    ])
    .meta({ type: 'object' }),
  async handler(input, { auth, store }) {
    const { entity_id, trait_names, include_lazy } = input;
    if (!visible(auth, await store.findEntity(auth.tenantId, entity_id, false, auth)))
      return { status: 'not_found' as const, entity_id };
    const rows = await store.traits.read(auth, {
      entity_ids: [entity_id],
      trait_names,
      scopes: layers(input),
      include_lazy,
    });
    return { status: 'found' as const, entity_id, ...compose(rows, include_lazy, Date.now()) };
  },
});
export const traitActionModule = { id: 'traits', actions: [set, list] } as const satisfies ActionModule;
