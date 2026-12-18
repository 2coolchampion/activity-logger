import { reciprocalRankFusion } from '@activity-logger/core';
import { searchCanvas, type AuthorizedCanvasItem } from '@activity-logger/core/layout';

// A remote match is only a ranking hint. Never use its text, counts or facets.
// Joining to the current replica also prevents a late response reviving a deletion.
export function splitQuery(query: string) {
  const filters: string[] = [], terms: string[] = [];
  for (const token of query.trim().split(/\s+/)) {
    if (/^is:pinned$/i.test(token)) continue;
    (/^(?:#|trait:|kind:)/i.test(token) ? filters : terms).push(token);
  }
  return { filters: filters.join(' '), terms: terms.join(' ') };
}

export function mergeSearch(items: readonly AuthorizedCanvasItem[], query: string, remote: readonly string[],
  offline: readonly string[] = []) {
  const { filters, terms } = splitQuery(query);
  const local = searchCanvas(items, filters + ' ' + terms);
  if (!terms || (!remote.length && !offline.length)) return local;
  const eligible = searchCanvas(items, filters);
  const byId = new Map(eligible.hits.map(item => [item.entityId, item]));
  const group = new Map(eligible.clusters.flatMap(g => g.entityIds.map(id => [id, g.key] as const)));
  if (offline.length) {
    const ranks = reciprocalRankFusion(local.hits.map(item => item.entityId), offline.filter(id => byId.has(id)));
    const groups = new Map<string, string[]>();
    for (const { id } of ranks) {
      const key = group.get(id)!;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(id);
    }
    return { hits: ranks.map(({ id }) => byId.get(id)!),
      clusters: Array.from(groups, ([key, entityIds]) => ({ key, entityIds })) };
  }
  const seen = new Set(local.hits.map(item => item.entityId));
  const groups = new Map(local.clusters.map(g => [g.key, [...g.entityIds]]));
  for (const id of remote) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    seen.add(id);
    local.hits.push(item);
    const key = group.get(id)!;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(id);
  }
  return { hits: local.hits, clusters: Array.from(groups, ([key, entityIds]) => ({ key, entityIds })) };
}
