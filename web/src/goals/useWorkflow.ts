import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { projectGoal, type GoalFrame, type GoalLink, type GoalMember } from '@activity-logger/core/workspace';
import type { Library } from '../library/LibraryGate';
import type { Client } from '../library/client';
import type { usePeeks } from '../canvas/PeekStack';
import { back, drill, escapeWorkflow, summaries, workflow } from './goalNavigation';
import { freeCell } from './geometry';
import { writeEdge } from './writes';

type Dialog = { type: 'remove'; member: GoalMember; links: GoalLink[] } |
  { type: 'link'; edge: GoalLink };
type Picker = { from?: string };
export type Workflow = ReturnType<typeof useWorkflow>;

export function useWorkflow(library: Library, masked: boolean, peeks: ReturnType<typeof usePeeks>) {
  const workspace = masked ? undefined : library.workspace;
  const rows = useMemo(() => summaries(library.cards, workspace), [library.cards, workspace]);
  const [stack, setStack] = useState<GoalFrame[]>([]);
  const [picker, pick] = useState<Picker>();
  const [dialog, edit] = useState<Dialog>();
  const [query, search] = useState('');
  const [selected, select] = useState<string>();
  const [message, report] = useState('');
  const [busy, saving] = useState(false);
  const cancel = useRef<(() => void) | null>(null);
  const frame = stack.at(-1);
  const goalId = frame?.goalId;
  const row = goalId ? rows.get(goalId) : undefined;
  const goal = row?.kind === 'goal' ? row : undefined;
  const graph = useMemo(() => projectGoal(goalId ?? '', workspace?.goalEdges ?? [], new Set(rows.keys())),
    [workspace, goalId, rows]);
  const memberIds = useMemo(() => new Set(graph.members.map(m => m.target_id)), [graph]);
  const writable = !!goal && library.online && library.actions.includes('entity_create') && !busy;

  function reset() {
    pick(undefined);
    edit(undefined);
    search('');
    select(undefined);
    report('');
  }
  useLayoutEffect(() => {
    if (library.refreshing) return;
    const next = workflow(stack, rows, workspace);
    if (next.length !== stack.length || masked) {
      reset();
      peeks.move('promote');
    } else if (goalId) {
      if (!library.online || (picker?.from && !memberIds.has(picker.from))) pick(undefined);
      if (dialog) {
        const stale = dialog.type === 'remove'
          ? !memberIds.has(dialog.member.target_id)
          : !memberIds.has(dialog.edge.source_id) || !memberIds.has(dialog.edge.target_id) ||
            (dialog.edge.edge_id && !graph.links.some(link => link.edge_id === dialog.edge.edge_id));
        if (!library.online || stale) edit(undefined);
      }
      if (frame.selectedId && !memberIds.has(frame.selectedId)) peeks.move('promote');
    }
    if (stack.length) setStack(next);
  }, [rows, library.refreshing, masked]);

  function patch(change: Partial<GoalFrame> | ((current: GoalFrame) => Partial<GoalFrame>)) {
    setStack(old => {
      const current = old.at(-1);
      if (!current || current.goalId !== goalId) return old;
      const next = typeof change === 'function' ? change(current) : change;
      return [...old.slice(0, -1), { ...current, ...next }];
    });
  }
  function enter(id: string, origin?: string) {
    if (rows.get(id)?.kind !== 'goal') return;
    const trail = frame ? [...stack.slice(0, -1), { ...frame, focusOrigin: origin ?? null }] : stack;
    const next = drill(trail, id);
    reset();
    setStack(next.frames);
    report(next.message);
    peeks.move('promote');
  }
  function leave(ancestor?: string) {
    reset();
    setStack(back(stack, ancestor));
    peeks.move('promote');
  }
  function dismiss() {
    switch (escapeWorkflow(!!cancel.current || !!dialog, !!peeks.path.length, !!frame?.selectedId)) {
      case 'cancel': if (cancel.current) cancel.current(); else edit(undefined); break;
      case 'peek': peeks.move('escape'); break;
      case 'clear': patch({ selectedId: null }); break;
      case 'back': leave(); break;
    }
  }
  async function save(task: (api: Client) => Promise<unknown>) {
    if (!writable || !workspace) return;
    saving(true);
    report('');
    edit(undefined);
    try { await task(library.workspaceClient(workspace.partition)); }
    catch { report('Could not save. Check for changes, missing access or a Goal cycle and retry.'); }
    finally {
      await library.reloadWorkspace();
      saving(false);
    }
  }
  function attach(id: string) {
    if (!goalId || !rows.has(id) || memberIds.has(id) || goalId === id) return;
    const point = freeCell(graph.members.map(m => m.props), Math.max(1, Math.min(3, Math.floor((innerWidth - 40) / 224))));
    void save(api => writeEdge(api, { relation_type: 'goal_member', source_id: goalId, target_id: id,
      scope: 'entity:' + goalId, sort_order: graph.members.length, props: { v: 1, ...point } }));
  }
  function connect(source_id: string, target_id: string) {
    if (!writable || source_id === target_id || !memberIds.has(source_id) || !memberIds.has(target_id)) return;
    const edge = graph.links.find(l => l.source_id === source_id && l.target_id === target_id);
    edit({ type: 'link', edge: edge ?? { source_id, target_id, relation_type: 'goal_link',
      scope: 'entity:' + goalId, sort_order: graph.links.length, props: { v: 1, label: '', condition: null } } });
  }
  function unlink(member: GoalMember, links: GoalLink[]) {
    void save(async api => {
      for (const link of links) await writeEdge(api, link, true);
      await writeEdge(api, member, true);
    });
  }
  function remove(member: GoalMember) {
    const links = graph.links.filter(l => l.source_id === member.target_id || l.target_id === member.target_id);
    if (links.length) edit({ type: 'remove', member, links });
    else unlink(member, []);
  }
  return { stack, frame, goal, rows, graph, memberIds,
    picker, pick, query, search, selected, select, message, busy, writable, dialog, edit, cancel,
    patch, enter, leave, dismiss, save, attach, connect, remove, unlink, reset,
    spatial() { reset(); setStack([]); },
  };
}
