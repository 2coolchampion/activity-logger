import type { GraphEntity, GraphEntityDetail } from '@activity-logger/core';

function edited(a: GraphEntity, b: GraphEntity) {
  return b.updated_at - a.updated_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function discovery(items: GraphEntity[]) {
  const recent = items.toSorted((a, b) =>
    (b.last_opened_at ?? b.updated_at) - (a.last_opened_at ?? a.updated_at) || edited(a, b));
  return { recent: recent.slice(0, 8), roots: items.filter(item => item.is_root).sort(edited) };
}

export function candidates(items: GraphEntity[], active?: GraphEntityDetail) {
  const neighbors = new Set((active ? [...active.children, ...active.backlinks] : []).map(link => link.entity.id));
  // The layout engine sorts by timestamp. Give it the rank so links outrank newer unrelated entities.
  return items.toSorted((a, b) => Number(neighbors.has(b.id)) - Number(neighbors.has(a.id)) || edited(a, b))
    .map(({ id }, index) => ({ entityId: id, updatedAtMs: -index }));
}

export function traitValue(input: string) {
  const text = input.trim();
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object') return value;
  } catch { /* Freeform strings need no quotes. */ }
  return text;
}
