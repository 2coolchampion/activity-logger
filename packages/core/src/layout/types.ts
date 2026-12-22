export type LayoutMode = 'focus' | 'search-cluster' | 'compact-list';
export interface Candidate {
  entityId: string;
  aspectRatio?: number;
  minWidth?: number;
  minHeight?: number;
  updatedAtMs?: number | null;
}
export interface SearchTraitCluster {
  key: string;
  entityIds: readonly string[];
}
export interface CompactDateBucket extends SearchTraitCluster {
  key: 'today' | 'last-7-days' | 'all';
}
export interface LayoutPlacement {
  entityId: string;
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
  lod: 'focus' | 'card' | 'preview';
  slot: 'center' | 'periphery' | 'cluster' | 'list';
  groupKey?: string;
  order: number;
}
export interface LayoutResult {
  engineId: string;
  mode: LayoutMode;
  placements: readonly LayoutPlacement[];
  focusIds: readonly string[];
  overflowIds: readonly string[];
}
export interface LayoutInput {
  viewport: { width: number; height: number; chPx?: number; padding?: number };
  focusIds: readonly string[];
  candidates: readonly Candidate[];
  mode: LayoutMode;
  previousLayout?: LayoutResult | null;
  maxFocusSlots?: number;
  searchClusters?: readonly SearchTraitCluster[];
  compactBuckets?: readonly CompactDateBucket[];
}
export type LayoutEngine = (input: LayoutInput) => LayoutResult;
