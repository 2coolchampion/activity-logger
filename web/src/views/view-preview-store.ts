import { compileView, previewViewDiff, type ViewGraph } from '@activity-logger/core/views';

export const consumers = ['Planning brief', 'Review checklist'];
export const runners = ['Codex Business', 'Codex Personal', 'Antigravity Native'];
const global = { scope: 'global', is_secret: false };
const policy = 'Development policy';
export const localGraph: ViewGraph = {
  entities: [...consumers, ...runners, policy].map(entity_id => ({ entity_id, is_secret: false })),
  slots: consumers.map(container_id => ({
    ...global, container_id, slot_key: 'development', target_entity_id: policy, sort_order: 0,
    query_spec: { category: 'code' }, fallback_text: 'Wait for quota to renew.',
  })),
  edges: runners.map((target_id, sort_order) => ({
    ...global, source_id: policy, target_id, relation_type: 'runner_candidate', sort_order,
  })),
  traits: runners.flatMap((entity_id, index) => [
    { ...global, entity_id, trait_name: 'runner.name', data: entity_id },
    { ...global, entity_id, trait_name: 'runner.category', data: 'code' },
    { ...global, entity_id, trait_name: 'runner.quota', data: 1 },
    { ...global, entity_id, trait_name: 'runner.instructions', data: [
      'Use the team workspace.', 'Switch to the personal workspace.', 'Open the native editor.',
    ][index] },
    { entity_id, trait_name: 'runner.detail', scope: 'client:studio', is_secret: true,
      data: 'Studio only · Private review' },
  ]),
};

export type PreviewState = {
  exhausted: string[];
  applied: string[];
  scope: 'global' | 'client:studio';
  streamer: boolean;
};
export function initialPreview(streamer = false): PreviewState {
  return { exhausted: [], applied: [], scope: 'global', streamer };
}
type Event = { type: 'toggle'; runner: string } | { type: 'scope'; scope: PreviewState['scope'] } |
  { type: 'apply' | 'discard' | 'streamer' };

export function updatePreview(state: PreviewState, event: Event): PreviewState {
  switch (event.type) {
    case 'scope': return { ...state, scope: event.scope };
    case 'streamer': return { ...state, streamer: !state.streamer };
    case 'toggle': return { ...state, exhausted: state.exhausted.includes(event.runner)
      ? state.exhausted.filter(id => id !== event.runner) : [...state.exhausted, event.runner] };
    case 'apply': return { ...state, applied: [...state.exhausted] };
    case 'discard': return { ...state, exhausted: [], applied: [] };
  }
}

// Only the owner of this local example has access to its private Traits.
// Keep projections out of state so privacy changes immediately cover both sides.
export function previewRows(state: PreviewState, graph = localGraph) {
  const options = { scopes: [state.scope], streamer_mode: state.streamer, readSecrets: true };
  const edits = state.applied.map(entity_id => ({ entity_id, scope: 'global', quota: 0 }));
  const changes = previewViewDiff(graph, consumers, edits, options);
  return consumers.flatMap(id => {
    const change = changes.find(c => c.before.view_id === id);
    const before = (change?.before ?? compileView(graph, id, options))?.slots[0];
    return before ? [{ id, before, after: change?.after.slots[0] }] : [];
  });
}
