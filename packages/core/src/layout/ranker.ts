import type { Candidate, RankedCandidate } from './types.ts';

export interface Edge { from: string; to: string }
export interface CoOpenAffinity extends Edge { count: number }
const defaults = { proximity: 10, recency: 4, halfLifeMs: 86400000, affinity: 2, pin: 0.6, freshness: 0.3, similarity: 3 };
export interface RankInput {
  items: readonly Candidate[];
  focusIds: readonly string[];
  edges: readonly Edge[];
  coOpenAffinities: readonly CoOpenAffinity[];
  nowMs: number;
  weights?: Partial<typeof defaults>;
}

export function compareIds(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function timestamp(item: Candidate) {
  return Number.isFinite(item.updatedAtMs) ? item.updatedAtMs! : -Infinity;
}

export function rankCandidates(input: RankInput): RankedCandidate[] {
  const w = { ...defaults, ...input.weights };
  const focus = new Set(input.focusIds);
  const neighbors = new Set<string>();
  const counts = new Map<string, number>();
  for (const { from, to } of input.edges) {
    if (focus.has(from)) neighbors.add(to);
    if (focus.has(to)) neighbors.add(from);
  }
  for (const { from, to, count } of input.coOpenAffinities) {
    const id = focus.has(from) ? to : focus.has(to) ? from : undefined;
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + count);
  }
  return input.items.map(item => {
    const age = Math.max(0, input.nowMs - timestamp(item));
    const count = counts.get(item.entityId) ?? 0;
    // Saturate repeated opens so even a long history cannot outweigh a direct link.
    const score = (neighbors.has(item.entityId) ? w.proximity : 0)
      + w.recency * 2 ** (-age / w.halfLifeMs)
      + w.similarity * (Number.isFinite(item.similarity) ? Math.max(-1, Math.min(1, item.similarity!)) : 0)
      + w.affinity * count / (1 + count)
      + (item.pinned ? w.pin : 0) + (item.fresh ? w.freshness : 0);
    return { ...item, score };
  }).sort((a, b) => b.score - a.score || timestamp(b) - timestamp(a) || compareIds(a.entityId, b.entityId));
}
