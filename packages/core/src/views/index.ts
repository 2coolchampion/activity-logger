import { filterText, type TextSpan } from '../secret-redaction.ts';
import { parseScopeKey } from '../scope-key.ts';

// A Slot targets a shared policy. Its runner_candidate Edges order whole
// runners. Each field is a separate Trait with its own visibility and Scope.
export const runnerTraits = [
  'runner.name', 'runner.quota', 'runner.category', 'runner.enabled',
  'runner.instructions', 'runner.detail',
] as const;
type Protected = { is_secret: boolean };
type Scoped = Protected & { scope: string };
type Ordered = Scoped & { sort_order: number };
export interface ViewGraph {
  entities: readonly (Protected & { entity_id: string })[];
  slots: readonly (Ordered & {
    container_id: string;
    slot_key: string;
    target_entity_id: string | null;
    query_spec: Record<string, unknown>;
    fallback_text: string | null;
  })[];
  edges: readonly (Ordered & { source_id: string; target_id: string; relation_type: string })[];
  traits: readonly (Scoped & {
    entity_id: string;
    trait_name: string;
    data: unknown;
    protected_data?: boolean;
    spans?: TextSpan[];
  })[];
}
export interface ViewOptions {
  scopes?: readonly string[];
  include_global?: boolean;
  readSecrets?: boolean;
  streamer_mode?: boolean;
  excludedEntityIds?: readonly string[];
}
export type QuotaEdit = { entity_id: string; scope: string; quota: number };
export type ViewChoice = {
  slot_key: string;
  status: 'resolved' | 'unresolved';
  runner_id: string | null;
  name: string | null;
  instructions: string | null;
  detail: string | null;
};
export type CompiledView = { view_id: string; slots: ViewChoice[] };

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compiler(graph: ViewGraph, options: ViewOptions, edits: readonly QuotaEdit[]) {
  const mask = options.streamer_mode || !options.readSecrets;
  const excluded = new Set(options.excludedEntityIds);
  const visible = new Set(graph.entities
    .filter(e => !excluded.has(e.entity_id) && !(mask && e.is_secret))
    .map(e => e.entity_id));
  const scopes = [...new Set([
    ...(options.include_global === false ? [] : ['global']),
    ...(options.scopes ?? []).filter(s => s !== 'global'),
  ])].filter(s => {
    const context = parseScopeKey(s);
    return context && (!context.entityId || visible.has(context.entityId));
  });

  // Persisted keys are unique within a layer. Later visible layers win.
  function layered<T extends Scoped>(rows: readonly T[], owner: (r: T) => string, key: (r: T) => string) {
    const result = new Map<string, Map<string, T>>();
    for (const scope of scopes) {
      for (const row of rows) {
        if (row.scope !== scope || (mask && row.is_secret) || !visible.has(owner(row))) continue;
        let group = result.get(owner(row));
        if (!group) result.set(owner(row), group = new Map());
        group.set(key(row), row);
      }
    }
    return result;
  }
  const slots = layered(graph.slots.filter(s => s.target_entity_id === null || visible.has(s.target_entity_id)),
    s => s.container_id, s => s.slot_key);
  const candidates = layered(graph.edges.filter(e => e.relation_type === 'runner_candidate' && visible.has(e.target_id)),
    e => e.source_id, e => e.target_id);
  const fields = layered(graph.traits.filter(t => !(mask && t.protected_data)), t => t.entity_id, t => t.trait_name);

  function field(id: string, name: typeof runnerTraits[number]) {
    const row = fields.get(id)?.get(name);
    if (!row) return;
    if (typeof row.data === 'string' && row.spans)
      return filterText({ plain_text: row.data, spans: row.spans }, mask).plain_text;
    // An edit can only replace a visible, effective quota. Never materialize
    // a missing or protected field by supplying its key in the request.
    if (name === 'runner.quota' && typeof row.data === 'number')
      return edits.find(e => e.entity_id === id && e.scope === row.scope)?.quota ?? row.data;
    return row.data;
  }
  function text(id: string, name: typeof runnerTraits[number]) {
    const value = field(id, name);
    return typeof value === 'string' ? value : null;
  }
  function resolve(slot: ViewGraph['slots'][number]): ViewChoice {
    const { slot_key, target_entity_id, query_spec } = slot;
    const category = query_spec.category;
    const supported = Object.keys(query_spec).every(key => key === 'category') &&
      (category === undefined || typeof category === 'string');
    const runners = target_entity_id && candidates.get(target_entity_id);
    if (supported && runners) {
      const ordered = [...runners.values()].sort((a, b) =>
        a.sort_order - b.sort_order || compare(a.target_id, b.target_id));
      for (const { target_id: id } of ordered) {
        const quota = field(id, 'runner.quota');
        const enabled = field(id, 'runner.enabled');
        if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0 ||
          (enabled !== undefined && enabled !== true) ||
          (category !== undefined && field(id, 'runner.category') !== category)) continue;
        return { slot_key, status: 'resolved', runner_id: id, name: text(id, 'runner.name'),
          instructions: text(id, 'runner.instructions'), detail: text(id, 'runner.detail') };
      }
    }
    return { slot_key, status: 'unresolved', runner_id: null, name: null,
      instructions: slot.fallback_text, detail: null };
  }
  return (view_id: string): CompiledView | null => {
    if (!visible.has(view_id)) return null;
    const ordered = [...(slots.get(view_id)?.values() ?? [])].sort((a, b) =>
      a.sort_order - b.sort_order || compare(a.slot_key, b.slot_key));
    return { view_id, slots: ordered.map(resolve) };
  };
}

export function compileView(graph: ViewGraph, viewId: string, options: ViewOptions = {}) {
  return compiler(graph, options, [])(viewId);
}

// Keep the caller's reading order. Only changed visible projections count,
// even if a dormant candidate is shared by many policies.
export function previewViewDiff(graph: ViewGraph, viewIds: readonly string[], edits: readonly QuotaEdit[],
  options: ViewOptions = {}) {
  const before = compiler(graph, options, []);
  const after = compiler(graph, options, edits);
  const changes: { before: CompiledView; after: CompiledView }[] = [];
  for (const id of new Set(viewIds)) {
    const original = before(id);
    const shadow = after(id);
    if (original && shadow && JSON.stringify(original) !== JSON.stringify(shadow))
      changes.push({ before: original, after: shadow });
  }
  return changes;
}
