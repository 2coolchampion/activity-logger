export interface BlobMetadata { id: string; name: string; mime: string; size: number }
export interface GraphEntity {
  id: string;
  title: string;
  traits: Record<string, unknown>;
  is_root: boolean;
  blob: BlobMetadata | null;
  plain_text: string;
  revision: number;
  created_at: number;
  updated_at: number;
  last_opened_at: number | null;
}
export interface GraphEdge {
  id: string;
  source_id: string;
  target_id: string;
  relation: string;
  created_at: number;
}
export interface LinkedGraphEntity {
  edge_id: string;
  relation: string;
  edge_created_at: number;
  entity: GraphEntity;
}
export interface GraphEntityDetail extends GraphEntity {
  children: LinkedGraphEntity[];
  backlinks: LinkedGraphEntity[];
}

export function wouldCreateCycle(
  edges: readonly Pick<GraphEdge, 'source_id' | 'target_id'>[],
  parentId: string,
  childId: string,
) {
  const children = Map.groupBy(edges, edge => edge.source_id);
  const reachable = new Set([childId]);
  for (const id of reachable) {
    if (id === parentId) return true;
    for (const edge of children.get(id) ?? []) reachable.add(edge.target_id);
  }
  return false;
}
