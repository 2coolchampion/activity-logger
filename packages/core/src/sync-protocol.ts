import type { TextProjection } from './actions/text-streams.ts';
import type { Entity } from './actions/entities.ts';

export interface SyncTrait {
  is_secret?: boolean;
  entity_id: string;
  trait_name: string;
  scope: string;
  revision: number;
  sync_policy: 'eager' | 'lazy';
  data?: unknown;
}
export interface SyncEdge {
  source_id?: string;
  target_id?: string;
  relation_type?: string;
  container_id?: string;
  slot_key?: string;
  target_entity_id?: string | null;
  scope: string;
  revision: number;
}
export interface SyncSchema {
  trait_name: string;
  active_version: number;
  sync_policy: 'eager' | 'lazy';
  schema: unknown;
}
export interface SyncSnapshot {
  textStreams?: TextProjection[];
  entities: Entity[];
  traits: SyncTrait[];
  edges: SyncEdge[];
  schemas: SyncSchema[];
  lazyTraitsByEntity: Record<string, string[]>;
}
interface Partition {
  tenantId: string;
  policyFingerprint: string;
}
interface Watermark extends Partition {
  compactionFloorSeq: number;
}
export interface SyncSnapshotResponse extends Watermark {
  mode: 'snapshot';
  snapshotSeq: number;
  snapshot: SyncSnapshot;
}
export interface SyncDeltaEntry {
  seq: number;
  recordKind: 'entity' | 'trait' | 'edge' | 'schema' | 'text_stream' | 'tombstone';
  recordKey: string;
  opKind: 'upsert' | 'delete' | 'schema_apply' | 'schema_rollback';
  revision: number;
  payload?: Entity | SyncTrait | SyncEdge | SyncSchema | TextProjection;
}
export interface SyncDeltaResponse extends Watermark {
  mode: 'delta';
  afterSeq: number;
  latestSeq: number;
  nextSeq: number;
  entries: SyncDeltaEntry[];
  refreshSnapshot?: boolean;
}
export type SyncPullResponse = SyncSnapshotResponse | SyncDeltaResponse;
export interface OutboxItem {
  operationId: string;
  action: string;
  input: Record<string, unknown>;
  baseRevision?: number;
  status?: 'rejected';
  error?: string;
}
export interface ConflictDetails {
  entityId: string;
  recordKey: string;
  expectedBaseRevision: number;
  currentRevision: number;
  serverSnapshot: Record<string, unknown> | null;
}
export interface ConflictRecord extends ConflictDetails {
  local: OutboxItem;
}
export interface SyncReplicaState extends Partition {
  cursor: number;
  snapshot: SyncSnapshot;
  outbox: OutboxItem[];
  conflicts: ConflictRecord[];
}
export function emptyReplica(tenantId: string, policyFingerprint: string): SyncReplicaState {
  return {
    tenantId,
    policyFingerprint,
    cursor: 0,
    outbox: [],
    conflicts: [],
    snapshot: { entities: [], traits: [], edges: [], schemas: [], lazyTraitsByEntity: {} },
  };
}
export function recordKey(row: Partial<SyncTrait & SyncEdge>): string {
  if (row.source_id) return [row.source_id, row.target_id, row.relation_type, row.scope].join('/');
  if (row.container_id) return [row.container_id, 'slot', row.slot_key, row.scope].join('/');
  if (row.entity_id && row.trait_name) return [row.entity_id, row.trait_name, row.scope].join('/');
  return row.entity_id ?? (row.trait_name ? 'schema/' + row.trait_name : '');
}
export function lazyIndex(rows: SyncTrait[]) {
  const index: Record<string, string[]> = {};
  for (const row of rows)
    if (row.sync_policy === 'lazy') {
      const names = (index[row.entity_id] ??= []);
      if (!names.includes(row.trait_name)) names.push(row.trait_name);
    }
  return index;
}
export function samePartition(a: Partition, b: Partition) {
  return a.tenantId === b.tenantId && a.policyFingerprint === b.policyFingerprint;
}
function reconcileConflicts(state: SyncReplicaState, removed = new Set<string>()) {
  if (!state.conflicts.length) return state;
  const { entities, traits, edges, schemas } = state.snapshot;
  const visible = new Set([
    ...entities.map(recordKey),
    ...traits.filter((trait) => 'data' in trait).map(recordKey),
    ...edges.map(recordKey),
    ...schemas.map(recordKey),
  ]);
  const conflicts = state.conflicts.map((conflict) => {
    const { serverSnapshot, recordKey: key, entityId } = conflict;
    if (!serverSnapshot) return conflict;
    if (!visible.has(key) || removed.has(key) || removed.has(entityId))
      return { ...conflict, serverSnapshot: null };
    return conflict;
  });
  return { ...state, conflicts };
}

export function applyPull(state: SyncReplicaState, pull: SyncPullResponse): SyncReplicaState {
  if (!samePartition(state, pull)) state = emptyReplica(pull.tenantId, pull.policyFingerprint);
  if (pull.mode === 'snapshot')
    return pull.snapshotSeq < state.cursor
      ? state
      : reconcileConflicts({ ...state, cursor: pull.snapshotSeq, snapshot: pull.snapshot });
  if (pull.afterSeq > state.cursor || pull.nextSeq <= state.cursor) return state;
  const entities = new Map(state.snapshot.entities.map((r) => [recordKey(r), r]));
  const traits = new Map(state.snapshot.traits.map((r) => [recordKey(r), r]));
  const edges = new Map(state.snapshot.edges.map((r) => [recordKey(r), r]));
  const schemas = new Map(state.snapshot.schemas.map((r) => [recordKey(r), r]));
  const streams = new Map(state.snapshot.textStreams?.map((row) => [row.entity_id, row]));
  const removed = new Set<string>();
  for (const { seq, recordKey: key, recordKind, payload } of pull.entries) {
    if (seq <= state.cursor) continue;
    if (recordKind === 'tombstone') {
      removed.add(key);
      traits.delete(key);
      edges.delete(key);
      if (!key.includes('/')) {
        entities.delete(key);
        streams.delete(key);
        for (const [k, t] of traits) if (t.entity_id === key || t.scope === 'entity:' + key) traits.delete(k);
        for (const [k, e] of edges)
          if (
            [e.source_id, e.target_id, e.container_id, e.target_entity_id].includes(key) ||
            e.scope === 'entity:' + key
          )
            edges.delete(k);
      }
    } else if (recordKind === 'entity') entities.set(key, payload as Entity);
    else if (recordKind === 'trait') traits.set(key, payload as SyncTrait);
    else if (recordKind === 'edge') edges.set(key, payload as SyncEdge);
    else if (recordKind === 'text_stream') {
      const row = payload as TextProjection;
      streams.set(row.entity_id, row);
    } else schemas.set(key, payload as SyncSchema);
  }
  const rows = [...traits.values()];
  return reconcileConflicts(
    {
      ...state,
      cursor: pull.nextSeq,
      snapshot: {
        entities: [...entities.values()],
        ...(streams.size && { textStreams: [...streams.values()] }),
        traits: rows,
        edges: [...edges.values()],
        schemas: [...schemas.values()],
        lazyTraitsByEntity: lazyIndex(rows),
      },
    },
    removed,
  );
}
export function hydrateLazy(state: SyncReplicaState, rows: SyncTrait[]) {
  const loaded = new Map(rows.map((t) => [recordKey(t), t]));
  return {
    ...state,
    snapshot: {
      ...state.snapshot,
      traits: state.snapshot.traits.map((t) => {
        const row = loaded.get(recordKey(t));
        return t.sync_policy === 'lazy' && row?.revision === t.revision ? row : t;
      }),
    },
  };
}
export function enqueue(state: SyncReplicaState, item: OutboxItem) {
  return state.outbox.some((i) => i.operationId === item.operationId)
    ? state
    : { ...state, outbox: [...state.outbox, item] };
}
export function acknowledge(state: SyncReplicaState, id: string) {
  return { ...state, outbox: state.outbox.filter((i) => i.operationId !== id) };
}
export function rejectEdit(
  state: SyncReplicaState,
  id: string,
  details: ConflictDetails,
  sentAt = state.cursor,
) {
  const local = state.outbox.find((i) => i.operationId === id);
  if (!local) return state;
  const next = { ...acknowledge(state, id), conflicts: [...state.conflicts, { ...details, local }] };
  // Another tab may have applied a redaction while the write was in flight.
  return state.cursor > sentAt ? reconcileConflicts(next) : next;
}
export function resolveEdit(state: SyncReplicaState, id: string, newOperationId?: string) {
  const conflict = state.conflicts.find((c) => c.local.operationId === id);
  if (!conflict) return state;
  const next = { ...state, conflicts: state.conflicts.filter((c) => c !== conflict) };
  return newOperationId
    ? enqueue(next, {
        ...conflict.local,
        operationId: newOperationId,
        baseRevision: conflict.currentRevision,
      })
    : next;
}
