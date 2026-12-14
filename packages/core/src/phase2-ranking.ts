import { compareIds } from './layout/ranker.ts';

export function reciprocalRankFusion(...lists: readonly string[][]) {
  const scores = new Map<string, number>();
  for (const list of lists) {
    let rank = 0;
    for (const id of new Set(list)) scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + ++rank));
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || compareIds(a.id, b.id));
}

export type RecallGroup = 'hr' | 'en' | 'code' | 'visual';
export interface RetrievalTrial {
  group: RecallGroup;
  relevant: string[];
  hybrid: string[];
  lexical: string[];
}
export function recallGate(trials: RetrievalTrial[]) {
  const groups = (['hr', 'en', 'code', 'visual'] as const).map((group) => {
    const rows = trials.filter((t) => t.group === group);
    function recall(field: 'hybrid' | 'lexical') {
      return (
        rows.reduce(
          (sum, t) =>
            sum +
            t.relevant.filter((id) => t[field].slice(0, 5).includes(id)).length /
              Math.max(1, t.relevant.length),
          0,
        ) / Math.max(1, rows.length)
      );
    }
    return { group, hybrid: recall('hybrid'), lexical: recall('lexical') };
  });
  return { groups, pass: groups.every((g) => g.hybrid >= 0.8 && g.hybrid >= g.lexical) };
}
