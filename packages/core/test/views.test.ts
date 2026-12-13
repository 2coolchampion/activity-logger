import { expect, test } from 'vitest';
import fc from 'fast-check';
import { compileView, previewViewDiff, type ViewGraph } from '../src/views/index.ts';
import { actionRegistry, executeAction, type ActionAuthContext, type ActionStore } from '../src/actions/index.ts';

const base = { scope: 'global', is_secret: false };
const ids = ['business', 'personal', 'native'];
const edit = (entity_id: string) => ({ entity_id, quota: 0, scope: 'global' });
const trait = (entity_id: string, name: string, data: unknown) => ({
  ...base, entity_id, trait_name: 'runner.' + name, data,
});
const graph: ViewGraph = {
  entities: ['a', 'b', 'other', 'policy', 'another', ...ids].map(entity_id => ({ entity_id, is_secret: false })),
  slots: ['a', 'b', 'other'].map(container_id => ({
    ...base, container_id, slot_key: 'build', sort_order: 1,
    target_entity_id: container_id === 'other' ? 'another' : 'policy',
    query_spec: { category: 'code' }, fallback_text: 'No runner',
  })),
  edges: ids.map((target_id, sort_order) => ({
    ...base, source_id: 'policy', target_id, sort_order, relation_type: 'runner_candidate',
  })),
  traits: ids.flatMap(id => [
    trait(id, 'name', id), trait(id, 'category', 'code'), trait(id, 'quota', 1),
    trait(id, 'instructions', 'Use ' + id),
  ]),
};
const current = (g: ViewGraph) => compileView(g, 'a')!.slots[0]!;
const views = ['b', 'other', 'a', 'b'];

test('only changed consumers in reading order, whole candidates and explicit unresolved fallback', () => {
  const saved = structuredClone(graph);
  expect(previewViewDiff(graph, views, [edit('personal')])).toEqual([]);
  for (const n of [1, 2, 3]) {
    const changes = previewViewDiff(graph, views, ids.slice(0, n).map(edit));
    expect(changes.map(c => c.before.view_id)).toEqual(['b', 'a']);
    for (const { before, after } of changes) {
      expect(before.slots[0]).toEqual(current(graph));
      expect(after.slots[0]).toEqual({
        slot_key: 'build', status: n === 3 ? 'unresolved' : 'resolved',
        runner_id: ids[n] ?? null, name: ids[n] ?? null, detail: null,
        instructions: n === 3 ? 'No runner' : 'Use ' + ids[n],
      });
    }
    changes[0]!.after.slots[0]!.name = 'changed detached result';
    expect(graph).toEqual(saved);
  }
});

test('visible layers override by key, respect project context and filter candidates', () => {
  const project = '00000000-0000-4000-8000-000000000001';
  const scope = 'entity:' + project;
  const scoped = {
    ...graph, entities: [...graph.entities, { entity_id: project, is_secret: true }],
    traits: [...graph.traits, { ...trait('business', 'quota', 0), scope },
      { ...trait('personal', 'detail', 'project'), scope },
      { ...trait('business', 'category', 'docs'), scope: 'client:docs' }],
  };
  const opts = { scopes: [scope], readSecrets: true };
  expect(compileView(scoped, 'a', opts)?.slots[0]).toMatchObject({ name: 'personal', detail: 'project' });
  expect(previewViewDiff(scoped, views, [edit('business')], opts)).toEqual([]);
  expect(compileView(scoped, 'a', { ...opts, streamer_mode: true })).toEqual(compileView(graph, 'a'));
  expect(compileView(scoped, 'a', { scopes: ['client:docs'] })?.slots[0]?.name).toBe('personal');
  expect(compileView(scoped, 'a', { include_global: false })?.slots).toEqual([]);
  expect(compileView(graph, 'a', { excludedEntityIds: ['a'] })).toBeNull();
});

test('redact fields and inline ranges before both resolution and comparison', () => {
  const privateGraph: ViewGraph = {
    ...graph,
    traits: graph.traits.map(t => {
      if (t.trait_name === 'runner.name') return { ...t, data: 'private', is_secret: true };
      if (t.trait_name === 'runner.instructions') return { ...t, data: 'go X', spans: [{
        span_id: '1', start_utf16: 3, end_utf16: 4, start_unicode: 3, end_unicode: 4,
        label: '#secret', is_secret: true,
      }] };
      return t;
    }),
  };
  const changes = previewViewDiff(privateGraph, views, [edit('business')], { readSecrets: true, streamer_mode: true });
  expect(changes).toHaveLength(2);
  expect(JSON.stringify(changes)).not.toMatch(/private|go X/);
  expect(current(privateGraph)).toMatchObject({ name: null, instructions: 'go [REDACTED]' });
  expect(compileView(privateGraph, 'a', { readSecrets: true })?.slots[0]?.name).toBe('private');
  const secretQuota = { ...graph, traits: graph.traits.map(t => ({
    ...t, protected_data: t.entity_id === 'business' && t.trait_name === 'runner.quota',
  })) };
  expect(current(secretQuota).name).toBe('personal');
  expect(previewViewDiff(secretQuota, views, [{ ...edit('business'), quota: 2 }])).toEqual([]);
});

test('protected and missing links never participate in the visible dependency graph', () => {
  for (const key of ['entities', 'slots', 'edges'] as const) {
    const hidden = { ...graph, [key]: graph[key].map(row => ({ ...row, is_secret: true })) };
    expect(previewViewDiff(hidden, views, [edit('business')])).toEqual([]);
  }
  const removed = { ...graph, entities: graph.entities.filter(e => e.entity_id !== 'business') };
  expect(current(removed).name).toBe('personal');
  expect(current(graph).name).toBe('business');
});

test('property: arbitrary quotas and storage permutations preserve priority and slot order', () => {
  const permutation = <T>(rows: readonly T[]) => fc.shuffledSubarray([...rows], { minLength: rows.length });
  const slots = [...graph.slots, { ...graph.slots[0]!, slot_key: 'alpha' }];
  fc.assert(fc.property(permutation(graph.edges), permutation(graph.traits), permutation(slots),
    fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 3, maxLength: 3 }),
    (edges, traits, slots, quotas) => {
      const g = { ...graph, edges, slots, traits: traits.map(t => t.trait_name === 'runner.quota'
        ? { ...t, data: quotas[ids.indexOf(t.entity_id)] } : t) };
      const expected = ids.find((_, i) => quotas[i]! > 0) ?? null;
      expect(compileView(g, 'a')?.slots.map(s => [s.slot_key, s.runner_id]))
        .toEqual([['alpha', expected], ['build', expected]]);
      const saved = structuredClone(g);
      const diff = previewViewDiff(g, views, ids.map(edit));
      expect(diff.length).toBe(expected ? 2 : 0);
      expect(g).toEqual(saved);
    }), { seed: 105 });
});

test('read actions disallow supplied graph, consent, duplicate edits and extra output fields', () => {
  const view_id = '00000000-0000-4000-8000-000000000001';
  for (const name of ['view_compile', 'view_preview_diff']) {
    const action = actionRegistry.get(name)!;
    expect(action.requiredScopes).toEqual(['graph:read']);
    expect(action.annotations.readOnlyHint).toBe(true);
    expect(action.idempotency).toBe('none');
    const input = name === 'view_compile' ? { view_id } : { view_ids: [view_id], edits: [edit(view_id)] };
    expect(action.inputSchema.safeParse(input).success).toBe(true);
    expect(action.inputSchema.safeParse({ ...input, graph, readSecrets: true }).success).toBe(false);
    expect(action.outputSchema.safeParse({ ...('view_id' in input ? { view: null } : { changes: [] }), graph }).success).toBe(false);
  }
  expect(actionRegistry.get('view_preview_diff')!.inputSchema.safeParse({
    view_ids: [view_id], edits: [edit(view_id), edit(view_id)],
  }).success).toBe(false);
});

test('registered handlers read fresh scoped rows and narrow every store read in Streamer Mode', async () => {
  const view_id = '00000000-0000-4000-8000-000000000001';
  const policy = '00000000-0000-4000-8000-000000000002';
  const runner = '00000000-0000-4000-8000-000000000003';
  const auth: ActionAuthContext = {
    tenantId: 'test', actorId: 'owner', ownerHash: 'owner', transport: 'http', credentialEpoch: 1,
    scopes: ['graph:read', 'graph:read-secret'], excludedEntityIds: [], expiresAtMs: null, revokedAtMs: null,
    connection: { id: 'test', clientName: 'tests', label: 'local', ownerLabel: null },
  };
  let quota = 1;
  const masked = (caller: ActionAuthContext) => expect(caller.scopes).toEqual(['graph:read']);
  const store = {
    transaction: (run: (tx: ActionStore) => Promise<unknown>) => run(store),
    graphRead: {
      entities(caller: ActionAuthContext, ids: string[]) {
        masked(caller);
        return ids.map(entity_id => ({ entity_id, is_secret: false }));
      },
    },
    edges: {
      slots(caller: ActionAuthContext) {
        masked(caller);
        return [{ ...graph.slots[0], container_id: view_id, target_entity_id: policy, query_spec: {} }];
      },
      links(caller: ActionAuthContext) {
        masked(caller);
        return [{ ...graph.edges[0], source_id: policy, target_id: runner }];
      },
    },
    traits: {
      read(caller: ActionAuthContext) {
        masked(caller);
        return [trait(runner, 'quota', quota), { ...trait(runner, 'detail', 'hidden'), is_secret: true }];
      },
    },
  } as unknown as ActionStore;
  const invoke = (name: string, input: object) =>
    executeAction(actionRegistry, name, { ...input, streamer_mode: true }, auth, store);
  const before = await invoke('view_compile', { view_id });
  expect(before).toMatchObject({ view: { slots: [{ runner_id: runner, detail: null }] } });
  const diff = await invoke('view_preview_diff', { view_ids: [view_id], edits: [edit(runner)] });
  expect(await invoke('view_compile', { view_id })).toEqual(before);
  quota = 0;
  const after = await invoke('view_compile', { view_id });
  expect(after).toMatchObject({ view: { slots: [{ status: 'unresolved' }] } });
  expect(diff).toEqual({ changes: [{ before: before.view, after: after.view }] });
});

test('property: arbitrary hidden values cannot affect either side of a public preview', () => {
  const baseline = previewViewDiff(graph, views, [edit('business')]);
  fc.assert(fc.property(fc.string(), fc.integer(), (detail, quota) => {
    const scope = 'client:private';
    const hidden = { ...graph, traits: [...graph.traits,
      { ...trait('personal', 'detail', detail), scope, is_secret: true },
      { ...trait('business', 'quota', quota), scope, is_secret: true },
    ] };
    expect(previewViewDiff(hidden, views, [edit('business')], { scopes: [scope] })).toEqual(baseline);
  }), { seed: 105 });
});
