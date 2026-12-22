export interface Trait { name: string; data?: unknown }
export interface Entity {
  entityId: string;
  title: string;
  body: string;
  traits: readonly Trait[];
  updatedAtMs?: number | null;
}
export interface Edge { parentId: string; childId: string }

export function wouldCreateCycle(edges: readonly Edge[], parentId: string, childId: string) {
  const children = Map.groupBy(edges, edge => edge.parentId);
  const reachable = new Set([childId]);
  for (const id of reachable) {
    if (id === parentId) return true;
    for (const edge of children.get(id) ?? []) reachable.add(edge.childId);
  }
  return false;
}

type EntityOrder = Pick<Entity, 'entityId' | 'updatedAtMs'>;

export function compareEntities(a: EntityOrder, b: EntityOrder) {
  return (b.updatedAtMs ?? -Infinity) - (a.updatedAtMs ?? -Infinity) ||
    (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0);
}

export function neighbors(id: string, entities: readonly Entity[], edges: readonly Edge[]) {
  const ids = new Set<string>();
  for (const { parentId, childId } of edges) {
    if (parentId === id) ids.add(childId);
    if (childId === id) ids.add(parentId);
  }
  return entities.filter(item => ids.has(item.entityId)).sort(compareEntities);
}
