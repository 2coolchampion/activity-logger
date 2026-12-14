import { z } from 'zod';
import { compileView, previewViewDiff, runnerTraits, type ViewGraph } from '../views/index.ts';
import { parseScopeKey } from '../scope-key.ts';
import { defineAction, type ActionContext } from './contract.ts';
import { canReadSecrets } from './entities.ts';
import { layers, read, scopeKey } from './shared.ts';

const id = z.uuid().toLowerCase();
const selection = z.strictObject({
  scopes: z.array(scopeKey).max(16).default([]),
  include_global: z.boolean().default(true),
  streamer_mode: z.boolean().default(false),
});
const choice = z.strictObject({
  slot_key: z.string(),
  status: z.enum(['resolved', 'unresolved']),
  runner_id: id.nullable(),
  name: z.string().nullable(),
  instructions: z.string().nullable(),
  detail: z.string().nullable(),
});
export const view = z.strictObject({ view_id: id, slots: z.array(choice) });
const edit = z.strictObject({
  entity_id: id, scope: scopeKey.default('global'), quota: z.number().nonnegative(),
});

async function snapshot({ store, auth: caller }: ActionContext, ids: string[], input: z.output<typeof selection>) {
  // Narrow the database reads too, including joins through secret Scope entities.
  const auth = input.streamer_mode
    ? { ...caller, scopes: caller.scopes.filter(s => s !== 'graph:read-secret') }
    : caller;
  const scopes = layers(input);
  const slots = await store.edges.slots(auth, ids, scopes);
  const policies = [...new Set(slots.flatMap(s => s.target_entity_id ? [s.target_entity_id] : []))];
  const edges = policies.length
    ? await store.edges.links(auth, policies, scopes, 'outgoing', ['runner_candidate']) : [];
  const runners = [...new Set(edges.map(e => e.target_id))];
  const contexts = scopes.flatMap(scope => parseScopeKey(scope)?.entityId ?? []);
  const entities = await store.graphRead.entities(auth, [...new Set([...ids, ...contexts, ...policies, ...runners])]);
  const traits = runners.length ? await store.traits.read(auth, {
    entity_ids: runners, scopes, trait_names: [...runnerTraits], include_lazy: true,
  }) : [];
  const graph: ViewGraph = { entities, slots, edges, traits };
  const options = { ...input, readSecrets: canReadSecrets(auth.scopes), excludedEntityIds: auth.excludedEntityIds };
  return { graph, options };
}

export const viewActionModule = {
  id: 'views',
  actions: [
    defineAction({
      ...read,
      name: 'view_compile',
      description: 'Resolve visible runner policies in a View using ordered Scope layers.',
      inputSchema: selection.extend({ view_id: id }),
      outputSchema: z.strictObject({ view: view.nullable() }),
      async handler(input, ctx) {
        const { graph, options } = await snapshot(ctx, [input.view_id], input);
        return { view: compileView(graph, input.view_id, options) };
      },
    }),
    defineAction({
      ...read,
      name: 'view_preview_diff',
      description: 'Compare visible Views in reading order with temporary runner quota overrides.',
      inputSchema: selection.extend({
        view_ids: z.array(id).min(1).max(50),
        edits: z.array(edit).min(1).max(50).refine(rows =>
          new Set(rows.map(row => row.entity_id + '/' + row.scope)).size === rows.length),
      }),
      outputSchema: z.strictObject({ changes: z.array(z.strictObject({ before: view, after: view })) }),
      async handler(input, ctx) {
        const { graph, options } = await snapshot(ctx, input.view_ids, input);
        return { changes: previewViewDiff(graph, input.view_ids, input.edits, options) };
      },
    }),
  ],
} as const;
