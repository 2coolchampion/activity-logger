import type { LayoutInput, RankedCandidate } from './types.ts';

export function stabilizePeriphery(input: LayoutInput, focusIds: readonly string[]) {
  const previous = input.previousLayout;
  const pool = input.rankedCandidates.filter(item => !focusIds.includes(item.entityId));
  if (previous?.mode !== 'focus' || previous.focusIds.length !== focusIds.length ||
      previous.focusIds.some((id, i) => id !== focusIds[i])) return pool;

  const { bonus = 0.25, swapThreshold = 0.15 } = input.hysteresis ?? {};
  const remaining = new Map(pool.map(item => [item.entityId, item]));
  const visible: RankedCandidate[] = [];
  for (const p of previous.placements) {
    const item = remaining.get(p.entityId);
    if (p.slot !== 'periphery' || !item) continue;
    remaining.delete(p.entityId);
    // Insertion against prior slot order avoids a non-transitive sort comparator.
    let i = visible.length;
    while (i && item.score > visible[i - 1]!.score + swapThreshold) i--;
    visible.splice(i, 0, item);
  }
  const result: RankedCandidate[] = [];
  let i = 0;
  for (const challenger of remaining.values()) {
    while (i < visible.length && visible[i]!.score + bonus >= challenger.score)
      result.push(visible[i++]!);
    result.push(challenger);
  }
  return result.concat(visible.slice(i));
}
