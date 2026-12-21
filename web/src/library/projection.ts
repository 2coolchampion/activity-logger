import type { LibraryItem } from '@activity-logger/core';
import { prepareAuthorizedCanvasItems } from '@activity-logger/core/layout';

export function facets(item: LibraryItem) {
  const visual = item.visual;
  return visual ? [...new Set([...visual.palette, visual.style, visual.composition])] : [];
}

export function facetToken(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, '-').replace(/^#/, '');
}

export function title(item: LibraryItem) {
  const first = item.text.trim().split('\n', 1)[0]?.slice(0, 90);
  return item.role ? item.role + ' · ' + first : (item.source_id?.startsWith('quick-') ? '' : item.source_id) || first || item.kind;
}

export function projectLibrary(items: LibraryItem[]) {
  const byId = new Map(items.map(item => [item.entity_id, item]));
  // Only server projections. No graph JSON, local editor drafts or original blobs.
  const cards = prepareAuthorizedCanvasItems(items.map(item => ({
    entityId: item.entity_id, kind: 'note', title: title(item),
    body: [item.text, ...facets(item)].filter(Boolean).join('\n'),
    traits: [item.kind, ...(item.visual ? ['visual-meta'] : []), ...facets(item).map(facetToken)],
    updatedAtMs: item.captured_at ? Date.parse(item.captured_at) : null,
    fresh: !!item.stale_after && Date.parse(item.stale_after) > Date.now(),
  })), { scopes: ['graph:read'], streamerMode: true });
  const edges = items.flatMap(item => item.source_ids.filter(id => byId.has(id))
    .map(to => ({ from: item.entity_id, to })));
  return { cards, byId, edges };
}

// A source can disappear between pages. Walk reverse links so a missing turn
// also withdraws its conversation and every idea that depends on it. A
// conversation and its ordered turns intentionally reference each other.
export function completeSources(items: LibraryItem[]) {
  const ids = new Set(items.map(item => item.entity_id));
  if (ids.size !== items.length) throw Error('Inconsistent source page');
  const dependents = new Map<string, string[]>();
  const missing = new Set<string>();
  for (const item of items) {
    if (item.kind === 'idea' && !item.source_ids.length) missing.add(item.entity_id);
    for (const source of item.source_ids) {
      if (!ids.has(source)) missing.add(source);
      const children = dependents.get(source) ?? [];
      children.push(item.entity_id);
      dependents.set(source, children);
    }
  }
  for (const id of missing)
    for (const child of dependents.get(id) ?? []) missing.add(child);
  return items.filter(item => !missing.has(item.entity_id));
}
