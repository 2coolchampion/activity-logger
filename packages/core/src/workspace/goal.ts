import { z } from 'zod';
import { GoalLinkProps, GoalMemberProps } from './contracts.ts';
import { assertSafeJsonInput, type Verification } from './verify.ts';

const id = z.guid().lowercase();
const fields = {
  source_id: id,
  target_id: id,
  scope: z.string(),
  sort_order: z.int32(),
  edge_id: id.optional(),
  revision: z.int().positive().optional(),
};
export const GoalEdge = z.discriminatedUnion('relation_type', [
  z.strictObject({ ...fields, relation_type: z.literal('goal_member'), props: GoalMemberProps }),
  z.strictObject({ ...fields, relation_type: z.literal('goal_link'), props: GoalLinkProps }),
]);
export type GoalEdge = z.infer<typeof GoalEdge>;
export type GoalMember = Extract<GoalEdge, { relation_type: 'goal_member' }>;
export type GoalLink = Extract<GoalEdge, { relation_type: 'goal_link' }>;

function inScope(goalId: string, edge: GoalEdge) {
  return (
    edge.scope === 'entity:' + goalId &&
    edge.source_id !== edge.target_id &&
    (edge.relation_type === 'goal_link' || edge.source_id === goalId)
  );
}

// Call with the complete membership graph at write time. Each reachable
// vertex is visited once, including for cyclic or diamond-shaped old data.
export function wouldCreateGoalCycle(goalId: string, targetId: string, edges: readonly GoalEdge[]) {
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.relation_type !== 'goal_member' || !inScope(edge.source_id, edge)) continue;
    if (!children.has(edge.source_id)) children.set(edge.source_id, []);
    children.get(edge.source_id)!.push(edge.target_id);
  }
  const pending = [targetId];
  const seen = new Set<string>();
  while (pending.length) {
    const next = pending.pop()!;
    if (next === goalId) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const id of children.get(next) ?? []) pending.push(id);
  }
  return false;
}

function invalid(code: string): Verification {
  return { valid: false, diagnostics: [{ path: '$', code, message: 'Invalid Goal relationship.' }] };
}
export function validateGoalEdge(
  goalId: string,
  input: unknown,
  edges: readonly GoalEdge[] = [],
): Verification {
  try {
    assertSafeJsonInput(input);
  } catch {
    return invalid('UNSAFE_INPUT');
  }
  const parsed = GoalEdge.safeParse(input, { jitless: true });
  if (!parsed.success || !inScope(goalId, parsed.data)) return invalid('INVALID_EDGE');
  const edge = parsed.data;
  if (edge.relation_type === 'goal_member') {
    if (wouldCreateGoalCycle(goalId, edge.target_id, edges)) return invalid('GOAL_CYCLE');
  } else {
    const members = new Set(
      edges.filter((e) => e.relation_type === 'goal_member' && inScope(goalId, e)).map((e) => e.target_id),
    );
    if (!members.has(edge.source_id) || !members.has(edge.target_id)) return invalid('MISSING_MEMBER');
  }
  return { valid: true, diagnostics: [] };
}

function ordered(a: GoalEdge, b: GoalEdge) {
  return (
    a.sort_order - b.sort_order ||
    a.source_id.localeCompare(b.source_id) ||
    a.target_id.localeCompare(b.target_id)
  );
}

// Merge completed pages of authorized edges, then prune against current
// visibility. No labels or other Entity data are inferred from the edges.
export function projectGoal(goalId: string, edges: readonly GoalEdge[], visibleIds: ReadonlySet<string>) {
  const members = new Map<string, GoalMember>();
  const links = new Map<string, GoalLink>();
  if (visibleIds.has(goalId)) {
    const latest = new Map<string | number, GoalEdge>();
    for (const [index, row] of edges.entries()) {
      const parsed = GoalEdge.safeParse(row, { jitless: true });
      if (!parsed.success) continue;
      const edge = parsed.data;
      const identity = edge.edge_id ?? index;
      if ((latest.get(identity)?.revision ?? -1) < (edge.revision ?? 0)) latest.set(identity, edge);
    }
    for (const edge of latest.values()) {
      if (!inScope(goalId, edge) || !visibleIds.has(edge.target_id) || !visibleIds.has(edge.source_id))
        continue;
      if (edge.relation_type === 'goal_member') {
        if ((members.get(edge.target_id)?.revision ?? -1) < (edge.revision ?? 0))
          members.set(edge.target_id, edge);
      } else {
        const key = edge.source_id + ':' + edge.target_id;
        if ((links.get(key)?.revision ?? -1) < (edge.revision ?? 0)) links.set(key, edge);
      }
    }
  }
  return {
    members: [...members.values()].sort(ordered),
    links: [...links.values()]
      .filter((e) => members.has(e.source_id) && members.has(e.target_id))
      .sort(ordered),
  };
}

export interface GoalFrame {
  goalId: string;
  panX: number;
  panY: number;
  zoom: number;
  selectedId: string | null;
  focusOrigin: string | null;
}
export function pushGoalFrame(stack: readonly GoalFrame[], frame: GoalFrame): GoalFrame[] {
  const index = stack.findIndex((f) => f.goalId === frame.goalId);
  if (index !== -1) return stack.slice(0, index + 1);
  return stack.length >= 16 ? stack.slice() : [...stack, frame];
}
export function popGoalFrame(stack: readonly GoalFrame[], ancestorId?: string): GoalFrame[] {
  if (ancestorId === undefined) return stack.slice(0, -1);
  const index = stack.findIndex((f) => f.goalId === ancestorId);
  return index === -1 ? stack.slice() : stack.slice(0, index + 1);
}
