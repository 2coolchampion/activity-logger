import { popGoalFrame, pushGoalFrame, projectGoal, GoalRecord, ConditionRecord,
  type GoalFrame } from '@activity-logger/core/workspace';
import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';
import type { Workspace } from '../workspace/documents';
import { initialCamera } from './geometry';

export type Summary = { entityId: string; title: string } & (
  | { kind: 'source'; card: AuthorizedCanvasItem }
  | { kind: 'goal'; record: GoalRecord; revision: number }
  | { kind: 'condition' | 'text' | 'entity' | 'code' }
);

export function summaries(cards: AuthorizedCanvasItem[], workspace?: Workspace) {
  const rows = new Map<string, Summary>();
  for (const row of workspace?.choices ?? [])
    rows.set(row.entity_id, { entityId: row.entity_id, title: row.title, kind: row.kind });
  for (const card of cards)
    rows.set(card.entityId, { entityId: card.entityId, kind: 'source', card, title: card.title });
  for (const { entity_id: entityId, trait_name, data, revision } of workspace?.records ?? []) {
    if (trait_name === '#goal') {
      const record = GoalRecord.parse(data);
      rows.set(entityId, { entityId, kind: 'goal', record, revision, title: record.title });
    } else if (trait_name === '#condition') {
      rows.set(entityId, { entityId, kind: 'condition', title: ConditionRecord.parse(data).title });
    }
  }
  return rows;
}

export function badge(row: Summary) {
  const type = row.kind === 'source' ? row.card.traits[0] : row.kind;
  return type === 'text' ? 'Note' : type.charAt(0).toUpperCase() + type.slice(1);
}

export function workflow(stack: GoalFrame[], rows: Map<string, Summary>, workspace?: Workspace) {
  const frames: GoalFrame[] = [];
  const visible = new Set(rows.keys());
  for (const frame of stack) {
    if (rows.get(frame.goalId)?.kind !== 'goal') break;
    const { selectedId, focusOrigin } = frame;
    const graph = projectGoal(frame.goalId, workspace?.goalEdges ?? [], visible);
    const member = (id: string | null) => graph.members.some(m => m.target_id === id);
    const droppedChild = focusOrigin && stack[frames.length + 1]?.goalId === focusOrigin && !member(focusOrigin);
    frames.push({ ...frame, selectedId: member(selectedId) ? selectedId : null,
      focusOrigin: member(focusOrigin) ? focusOrigin : null });
    if (droppedChild) break;
  }
  return frames;
}

export function drill(stack: GoalFrame[], goalId: string) {
  const frames = pushGoalFrame(stack, { ...initialCamera, goalId, selectedId: null, focusOrigin: null });
  const message = frames.length > stack.length ? '' : frames.at(-1)?.goalId === goalId
    ? 'Returned to an open Goal.' : 'Limit of 16 open Goals reached.';
  return { frames, message };
}
export const back = popGoalFrame;

export function escapeWorkflow(gesture: boolean, peek: boolean, selected: boolean) {
  return gesture ? 'cancel' : peek ? 'peek' : selected ? 'clear' : 'back';
}
