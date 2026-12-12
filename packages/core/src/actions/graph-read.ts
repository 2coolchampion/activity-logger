import { z } from 'zod';
import { defineAction, type ActionAuthContext } from './contract.ts';
import { entity, type Entity } from './entities.ts';
import { edge, slot } from './edges.ts';
import { composition, compose, trait, presentTrait } from './traits.ts';
import { jsonObject, layers, read, scopeKey, selection, traitName } from './shared.ts';
import type { ActionModule } from './registry.ts';

export interface GraphReadActionStore {
  graphRead: { entities(auth: ActionAuthContext, ids: string[]): Promise<Entity[]> };
}
const search = defineAction({
  ...read,
  name: 'graph_search',
  description: 'Find visible Traits by JSON containment and literal text.',
  inputSchema: z.strictObject({
    trait_name: traitName.optional(),
    scopes: z.array(scopeKey).default(['global']),
    data_contains: jsonObject.optional(),
    text_query: z.string().optional(),
    include_lazy: z.boolean().default(false),
    limit: z.int().min(1).max(50).default(20),
  }),
  outputSchema: z.strictObject({ matches: z.array(trait) }),
  async handler({ trait_name, ...input }, { auth, store }) {
    const rows = await store.traits.read(auth, {
      ...input,
      trait_names: trait_name ? [trait_name] : undefined,
      omit_lazy_rows: true,
    });
    const now = Date.now();
    return { matches: rows.map((row) => presentTrait(row, now)) };
  },
});
const batch = defineAction({
  ...read,
  name: 'graph_batch_read',
  description: 'Read up to fifty Entities with scoped Traits and optional Edges and Resolver Slots.',
  inputSchema: z.strictObject({
    entity_ids: z
      .array(z.uuid())
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length),
    ...selection,
    include_edges: z.boolean().default(false),
    include_resolver_slots: z.boolean().default(false),
  }),
  outputSchema: z.strictObject({
    entities: z.array(
      entity.extend({
        ...composition,
        outgoing_edges: z.array(edge).optional(),
        incoming_edges: z.array(edge).optional(),
        resolver_slots: z.array(slot).optional(),
      }),
    ),
    missing_entity_ids: z.array(z.uuid()),
  }),
  async handler(input, { auth, store }) {
    const scopes = layers(input);
    const rows = await store.graphRead.entities(auth, input.entity_ids);
    const ids = rows.map((row) => row.entity_id);
    const traits = await store.traits.read(auth, {
      entity_ids: ids,
      scopes,
      include_lazy: input.include_lazy,
    });
    const links = input.include_edges ? await store.edges.links(auth, ids, scopes, 'both') : undefined;
    const slots = input.include_resolver_slots ? await store.edges.slots(auth, ids, scopes) : undefined;
    const byEntity = Map.groupBy(traits, (t) => t.entity_id);
    const outgoing = links && Map.groupBy(links, (e) => e.source_id);
    const incoming = links && Map.groupBy(links, (e) => e.target_id);
    const containers = slots && Map.groupBy(slots, (s) => s.container_id);
    const now = Date.now();
    return {
      entities: rows.map((row) => ({
        ...row,
        ...compose(byEntity.get(row.entity_id) ?? [], input.include_lazy, now),
        ...(outgoing &&
          incoming && {
            outgoing_edges: outgoing.get(row.entity_id) ?? [],
            incoming_edges: incoming.get(row.entity_id) ?? [],
          }),
        ...(containers && { resolver_slots: containers.get(row.entity_id) ?? [] }),
      })),
      missing_entity_ids: input.entity_ids.filter((id) => !ids.includes(id.toLowerCase())),
    };
  },
});
export const graphReadActionModule = {
  id: 'graph-read',
  actions: [search, batch],
} as const satisfies ActionModule;
