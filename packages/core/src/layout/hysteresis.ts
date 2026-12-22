import { compareEntities } from '../graph.ts';
import type { LayoutInput } from './types.ts';

export function stabilizePeriphery(input: LayoutInput, focusIds: readonly string[]) {
  const previous = input.previousLayout;
  const pool = input.candidates.filter(item => !focusIds.includes(item.entityId));
  const order = new Map<string, number>();
  if (previous?.mode === 'focus' && previous.focusIds.length === focusIds.length &&
      previous.focusIds.every((id, i) => id === focusIds[i])) {
    for (const p of previous.placements) if (p.slot === 'periphery') order.set(p.entityId, p.order);
  }
  return pool.sort((a, b) => (order.get(a.entityId) ?? Infinity) - (order.get(b.entityId) ?? Infinity)
    || compareEntities(a, b));
}
