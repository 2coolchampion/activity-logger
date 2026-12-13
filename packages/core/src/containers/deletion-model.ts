export type DeletionDecision = 'keep_standalone' | 'invalidate_everywhere';
export interface OwnedItem {
  id: string;
  text: string;
  revision: number;
  isSecret?: boolean;
  markers?: { startUtf16: number; endUtf16: number; isSecret: boolean }[];
}
export interface IncomingReference {
  consumer: string;
  target: string;
  hidden?: boolean;
}
export interface DeletionState {
  containerId: string;
  prose: string;
  sourceRevision: number;
  version: number;
  snapshotId?: string;
  owned: OwnedItem[];
  references: IncomingReference[];
  standalone: OwnedItem[];
  invalidations: IncomingReference[];
  tombstones: string[];
  receipt?: { operation_id: string; status: 'retired' };
}
export type DeletionCommand =
  | { kind: 'inspect' | 'cancel'; full?: boolean; streamerMode?: boolean }
  | { kind: 'insert' | 'remove'; reference: IncomingReference }
  | {
      kind: 'commit';
      operation_id: string;
      impactToken: string;
      decisions: Record<string, DeletionDecision>;
      defaultDecision?: DeletionDecision;
    };

export function inspectDeletion(state: DeletionState, full = false, streamerMode = false) {
  const mask = !full || streamerMode;
  const incoming = (id: string) =>
    state.references.filter((ref) => ref.target === id && (!mask || !ref.hidden));
  const impactedItems = state.owned
    .filter((item) => !mask || (!item.isSecret && !item.markers?.some((m) => m.isSecret)))
    .map((item) => ({ entityId: item.id, consumers: incoming(item.id) }))
    .filter((item) => item.consumers.length);
  return {
    impactToken: mask
      ? JSON.stringify(['preview', impactedItems, incoming(state.containerId)])
      : JSON.stringify(['retire', state.containerId, state.version, state.snapshotId, state.sourceRevision,
          state.owned.map(({ id, revision }) => [id, revision])]),
    impactedItems,
    directConsumers: incoming(state.containerId),
  };
}

// Version tracks every effective edit, including remove/reinsert of the same reference.
export function deletionStep(state: DeletionState, command: DeletionCommand) {
  switch (command.kind) {
    case 'inspect':
      return { state, status: 'inspected', ...inspectDeletion(state, command.full, command.streamerMode) };
    case 'cancel':
      return { state, status: 'cancelled' };
    case 'insert':
    case 'remove': {
      if (state.receipt) return { state, status: 'closed' };
      const ref = command.reference;
      const remaining = state.references.filter(
        (r) => r.consumer !== ref.consumer || r.target !== ref.target,
      );
      const insert = command.kind === 'insert';
      if (insert === (remaining.length !== state.references.length)) return { state, status: 'unchanged' };
      return {
        state: { ...state, version: state.version + 1, references: insert ? [...remaining, ref] : remaining },
        status: 'edited',
      };
    }
    case 'commit': {
      if (state.receipt)
        return { state, status: state.receipt.operation_id === command.operation_id ? 'retired' : 'closed' };
      const report = inspectDeletion(state, true);
      if (command.impactToken !== report.impactToken) return { state, status: 'stale_impact' };
      const choice = (id: string) => command.decisions[id] ?? command.defaultDecision;
      if (report.impactedItems.some((item) => !choice(item.entityId)))
        return { state, status: 'missing_decision' };
      const kept = state.owned.filter((item) => choice(item.id) === 'keep_standalone');
      const removed = [
        state.containerId,
        ...state.owned.filter((item) => !kept.includes(item)).map((item) => item.id),
      ];
      const receipt = { operation_id: command.operation_id, status: 'retired' as const };
      return {
        status: receipt.status,
        state: {
          ...state,
          receipt,
          version: state.version + 1,
          owned: [],
          prose: '',
          standalone: [...state.standalone, ...kept],
          tombstones: [...state.tombstones, ...removed],
          invalidations: [
            ...state.invalidations,
            ...state.references.filter((r) => removed.includes(r.target)),
          ],
        },
      };
    }
  }
}
