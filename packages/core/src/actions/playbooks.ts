import { z } from 'zod';
import {
  ActionForbiddenError,
  defineAction,
  type ActionContext,
  type ActionAuthContext,
} from './contract.ts';
import { operation_id, timestamp } from './entities.ts';
import { scopeKey, read, revision } from './shared.ts';
import { view } from './views.ts';
import { runPlan, runStep } from '../playbook.ts';
const id = z.uuid().toLowerCase(),
  scope = scopeKey.default('global'),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
const skill = z.strictObject({ skill_id: id, scope });
const release = z.strictObject({ operation_id: id, id, digest, lineage: digest, source_revision: digest });
const harness = skill.extend({
  destination: z.literal('harness'),
  installed: release.optional(),
  recovery: release.optional(),
});
const relative_path = z.string().max(200);
const bundle = z.strictObject({
  version: z.string().max(512),
  document: z.string().max(262144),
  digest,
  resources: z.array(z.strictObject({ relative_path, content: z.string().max(262144) })).max(64),
  manifest: z.array(z.strictObject({ relative_path, sha256: digest })).max(65),
});
const book = z.strictObject({ playbook_id: id, scope });
const fact = z.strictObject({
  quota: z.number().nonnegative(),
  verified_at: timestamp,
  stale_after: timestamp,
  source_sensor_id: id,
  stale: z.boolean(),
});
const run = book.extend({ operation_id, base_revision: revision, source_revision: digest });
const receipt = z.strictObject({ run_id: id, status: z.enum(['ready', 'failed', 'pending']) });
const history = z.strictObject({
  plan: runPlan.nullable(),
  steps: z.array(runStep).max(4),
  valid: z.boolean(),
  diagnostic: z.enum(['invalid_trace', 'failed', 'incomplete']).nullable(),
});
type Strict = z.ZodObject<z.core.$ZodShape, z.core.$strict>;
export interface PlaybookStore {
  prepare(name: string, input: Record<string, unknown>, auth: ActionAuthContext): Promise<unknown>;
  run(name: string, input: Record<string, unknown>, ctx: ActionContext): Promise<unknown>;
  replay(name: string, receipt: Record<string, unknown>, ctx: ActionContext): Promise<boolean>;
}
function action<const N extends string, I extends Strict, O extends Strict>(
  name: N,
  description: string,
  inputSchema: I,
  outputSchema: O,
  mode: 'read' | 'define' | 'execute' | 'authorize' = 'read',
) {
  const write = mode === 'define' || mode === 'execute';
  return defineAction({
    ...read,
    name,
    description,
    inputSchema,
    outputSchema,
    requiredScopes:
      mode === 'read'
        ? ['graph:read']
        : mode === 'define'
          ? ['graph:read', 'graph:write', 'schema:write']
          : ['graph:read', 'graph:write'],
    annotations: { ...read.annotations, readOnlyHint: !write },
    idempotency: write ? 'operation_id' : 'none',
    compoundMutation: write,
    streamReceipt: mode === 'execute',
    async prepare(input, auth, store) {
      if (mode === 'execute') return store.playbooks?.prepare(name, input, auth);
    },
    async canReplay(receipt, ctx) {
      return (await ctx.store.playbooks?.replay(name, receipt, ctx)) ?? false;
    },
    async handler(input, ctx) {
      if (!ctx.store.playbooks) throw new ActionForbiddenError();
      return (await ctx.store.playbooks.run(name, input, ctx)) as z.input<O>;
    },
  });
}
export const playbookActionModule = {
  id: 'playbooks',
  actions: [
    action('read_skill', 'Compile the permitted skill View and shared resources.', skill, bundle),
    action(
      'authorize_skill_deployment',
      'Reauthorize the reviewed harness and current skill lineage.',
      harness,
      bundle.extend({ lineage: digest, source_revision: digest }),
      'authorize',
    ),
    action(
      'skill_deployment_step',
      'Verify a harness dispatch or reconcile its observed result.',
      harness.extend({
        operation_id: id,
        binding: digest,
        verb: z.enum(['apply', 'rollback']),
        next: release,
        source_revision: digest,
        step: z.enum(['dispatch', 'success', 'failure']),
      }),
      receipt.extend({ operation_id: id, run_id: id.nullable() }),
      'execute',
    ),
    action(
      'playbook_define',
      'Bind a runner Sensor, policy, View and reviewed inbox on a new Playbook.',
      z.strictObject({ operation_id, scope, sensor_id: id, policy_id: id, view_id: id }),
      z.strictObject({ playbook_id: id, executor_id: id, revision }),
      'define',
    ),
    action(
      'playbook_preview',
      'Preview the current View and an isolated quota change.',
      book.extend({ quota: z.number().nonnegative().optional() }),
      z.strictObject({
        revision,
        source_revision: digest,
        before: view,
        after: view,
        fact: fact.nullable(),
        health: z.enum(['idle', 'pending', 'ready', 'failed']),
        last_run: id.nullable(),
      }),
    ),
    action(
      'sensor_refresh',
      'Verify the bound runner quota and refresh its freshness.',
      run,
      receipt,
      'execute',
    ),
    action(
      'playbook_deploy',
      'Deliver the reviewed compiled View to the bound inbox.',
      run,
      receipt,
      'execute',
    ),
    action(
      'playbook_delivery',
      'Read a still-current authorized inbox delivery.',
      book,
      z.strictObject({ document: z.string().max(65536), digest, run_id: id }),
    ),
    action(
      'playbook_history',
      'Verify a run against its pinned rules.',
      z.strictObject({ run_id: id }),
      history,
    ),
    action(
      'candy_history',
      'Inspect verified Candy runs and identify legacy audit entries.',
      z.strictObject({}),
      z.strictObject({
        runs: z.array(
          z.strictObject({ run_id: id, valid: z.boolean(), event: z.string(), status: z.string() }),
        ),
        legacy: z.array(
          z.strictObject({
            event: z.string(),
            model: z.string(),
            at: timestamp,
            verifiable: z.literal(false),
          }),
        ),
      }),
    ),
  ] as const,
};
type Def = (typeof playbookActionModule.actions)[number];
export type PlaybookRequest = {
  [A in Def as A['name']]: { name: A['name']; input: z.output<A['inputSchema']> };
}[Def['name']];
