import { describe, expect, it, vi } from 'vitest';
import { projectGoal, type GoalEdge, type GoalFrame } from '@activity-logger/core/workspace';
import { back, drill, escapeWorkflow, summaries, workflow } from '../src/goals/goalNavigation';
import { connectorRoute, move, zoomAt, initialCamera, world, freeCell } from '../src/goals/geometry';
import { contextFor } from '../src/keys/context';
import { loadWorkspace, workspacePartition } from '../src/workspace/documents';
import { specs } from '../src/workspace/defaults';
import { restoreWorkspace } from '../src/library/cache';
import type { Client } from '../src/library/client';
import { prepareDocument, writeEdge } from '../src/goals/writes';

describe('Workflow navigation', () => {
  it('restores ancestor cameras, jumps on loops and caps depth', () => {
    const root = { ...drill([], 'road').frames[0], selectedId: 'jacket', zoom: 2, panX: 22 };
    const child = drill([root], 'cold').frames;
    const nested = drill(child, 'kit').frames;
    expect(back(nested)).toEqual(child);
    expect(back(nested, 'road')).toEqual([root]);
    expect(drill(nested, 'road')).toEqual({ frames: [root], message: expect.stringContaining('Returned') });
    let frames: GoalFrame[] = [];
    for (let i = 0; i < 16; i++) frames = drill(frames, String(i)).frames;
    expect(drill(frames, 'overflow').frames).toEqual(frames);
    expect(back([root])).toEqual([]);
  });

  it('unwinds gestures, Peek, selection, and navigation in order', () => {
    expect(escapeWorkflow(true, true, true)).toBe('cancel');
    expect(escapeWorkflow(false, true, true)).toBe('peek');
    expect(escapeWorkflow(false, false, true)).toBe('clear');
    expect(escapeWorkflow(false, false, false)).toBe('back');
    expect(contextFor(null, false, false, 0, '', false, false, true))
      .toMatchObject({ goalGraphOpen: true, canvas: false });
  });

  it('anchors zoom, accounts for pan and converts pointer movement into world coordinates', () => {
    const point = { x: 240, y: 212 };
    const anchor = world(initialCamera, point);
    const zoomed = zoomAt(initialCamera, point, 6);
    expect(zoomed.zoom).toBe(3);
    expect(world(zoomed, point)).toEqual(anchor);
    const moved = { x: 100, y: 0 };
    const pinched = zoomAt(zoomed, point, .1, moved);
    expect(pinched.zoom).toBe(.25);
    expect(world(pinched, moved)).toEqual(anchor);
    expect(move(anchor, -60, 30, zoomed.zoom)).toEqual({ x: 180, y: 90 });
    expect(move(anchor, 1e6, -1e6)).toEqual({ x: 100000, y: -100000 });
  });

  it('joins facing edge centers with straight lines and centers the label in the gap', () => {
    const first = { x: 0, y: 0 };
    const next = { x: 416, y: 0 };
    expect(connectorRoute(first, next)).toMatchObject({ path: 'M 200 44 L 416 44', x: 308, y: 44 });
    expect(connectorRoute(next, first).path).toBe('M 416 44 L 200 44');
    expect(connectorRoute(first, { x: 2, y: 176 }).path).toBe('M 100 88 L 102 176');
    expect(connectorRoute(first, { x: 0, y: -176 }).path).toBe('M 100 0 L 100 -88');
  });

  it('rounds both steps and keeps the label at the midpoint when nodes move', () => {
    const route = connectorRoute({ x: 0, y: 0 }, { x: 400, y: 60 });
    expect(route).toMatchObject({ x: 300, y: 74 });
    expect(route.path).toBe('M 200 44 L 290 44 Q 300 44 300 54 L 300 94 Q 300 104 310 104 L 400 104');
    const vertical = connectorRoute({ x: 60, y: 200 }, { x: 0, y: 0 });
    expect(vertical.path).toBe('M 160 200 L 160 154 Q 160 144 150 144 L 110 144 Q 100 144 100 134 L 100 88');
  });

  it('keeps links and labels clear of intervening nodes in rows and columns', () => {
    const origin = { x: 0, y: 0 };
    const row = connectorRoute(origin, { x: 832, y: 0 }, [{ x: 416, y: 0 }]);
    expect(row.x).toBe(516);
    expect(row.y).toBeLessThan(-22);
    expect(row.path).toContain('M 200 44 L');
    expect(row.path).toContain('L 832 44');
    const column = connectorRoute(origin, { x: 0, y: 352 }, [{ x: 0, y: 176 }]);
    expect(column.x).toBeGreaterThan(288);
    expect(column.y).toBe(220);
    expect(column.path).toContain('L 100 352');
  });

  it('attaches the label to a short saved link without covering either endpoint', () => {
    const route = connectorRoute({ x: 0, y: 0 }, { x: 224, y: 0 });
    expect(route.path).toBe('M 200 44 L 224 44');
    expect(route.x).toBe(212);
    expect(route.y).toBeLessThan(-22);
    expect(route.leader).toBe(`M 212 44 L 212 ${route.y}`);
  });

  it('fills free grid cells without overlapping manually moved cards', () => {
    const first = freeCell([]);
    expect(first).toEqual({ x: 0, y: 0 });
    expect(freeCell([first])).toEqual({ x: 416, y: 0 });
    expect(freeCell([{ x: 30, y: 0 }, { x: 832, y: 0 }])).toEqual({ x: 0, y: 176 });
  });
});

const id = () => crypto.randomUUID();
const goal = id(), jacket = id(), start = id(), verifier = id();
const scope = 'entity:' + goal;
const member = (target_id: string) => ({
  scope, source_id: goal, target_id, relation_type: 'goal_member' as const,
  props: { v: 1 as const, x: 12, y: -4 }, sort_order: 0, revision: 1, edge_id: id(),
});
const first = member(start), last = member(jacket);
const link: GoalEdge = { scope, source_id: start, target_id: jacket, relation_type: 'goal_link',
  props: { v: 1, label: 'Pack', condition: 'if warm' }, sort_order: 0, revision: 1, edge_id: id() };

it('joins completed cursor pages, restores authorized summaries offline and drops missing endpoints', async () => {
  const spec = { entity_id: verifier, revision: 1, schema_version: 1, active_version: 1, diagnostics: [],
    verifier_id: null, verifier_revision: null, link_revision: null, trait_name: '#verifier-spec',
    schema_status: 'compatible', data: specs['#goal'] };
  const doc = { ...spec, entity_id: goal, trait_name: '#goal', data: { v: 1, title: 'Road Trip', icon: 'project' },
    verifier_id: verifier, verifier_revision: 1, link_revision: 1 };
  let changed = true;
  const invoke = vi.fn(async (name, { kind, after, after_edge }) => {
    const page = { next: null, seq: 7 };
    if (name === 'workspace_choices') return { ...page, records: [
      { kind: 'text', title: 'Jacket', entity_id: jacket }, { kind: 'code', title: 'Start', entity_id: start },
    ] };
    if (kind !== 'goal-members') return { ...page, records: [spec, doc].filter(row => row.trait_name === kind) };
    if (changed) { changed = false; return { ...page, seq: 8, records: [] }; }
    if (after) return { ...page, records: [{ ...last, links: [] }] };
    return { ...page, next: start, next_edge: after_edge ? undefined : link.edge_id,
      records: [{ ...first, links: after_edge ? [link] : [] }] };
  });
  const actions = ['workspace_list', 'workspace_choices', 'source_list'];
  const partition = workspacePartition('session', actions);
  const saved = await loadWorkspace({ invoke } as unknown as Client, partition, actions);
  expect(saved.goalEdges).toHaveLength(3);
  expect(invoke.mock.calls.every(([name]) => name.startsWith('workspace_'))).toBe(true);
  const { workspace } = restoreWorkspace({ session: 'session', items: [], history: [],
    workspace: saved, expires: Date.now() + 10000 });
  const rows = summaries([], workspace);
  expect(rows.get(goal)?.kind).toBe('goal');
  expect(projectGoal(goal, workspace!.goalEdges!, new Set(rows.keys())).links).toEqual([link]);
  const stack = [{ ...drill([], goal).frames[0], selectedId: jacket }];
  rows.delete(jacket);
  expect(projectGoal(goal, workspace!.goalEdges!, new Set(rows.keys())).links).toEqual([]);
  expect(workflow(stack, rows, workspace)[0].selectedId).toBeNull();
  rows.delete(goal);
  expect(workflow(stack, rows, workspace)).toEqual([]);
});

it('replays creation receipts and uses only strict scoped revisions when moving or unlinking', async () => {
  const invoke = vi.fn(async (name: string, _input: unknown) =>
    ({ entity_id: goal, status: name === 'trait_put' ? 'set' : 'upserted' }));
  const client = { invoke } as unknown as Client;
  const create = prepareDocument('#goal', 'Road Trip', verifier);
  await create(client);
  await create(client);
  expect(invoke.mock.calls.slice(0, 3)).toEqual(invoke.mock.calls.slice(3));
  expect(invoke.mock.calls[1][1]).toMatchObject({ source_id: goal, target_id: verifier, relation_type: 'verified_by' });
  await writeEdge(client, last);
  await writeEdge(client, link, true);
  expect(invoke.mock.calls[6]).toEqual(['edge_update', expect.objectContaining({ base_revision: 1, scope })]);
  expect(invoke.mock.calls[7]).toEqual(['edge_delete', expect.objectContaining({ base_revision: 1, scope })]);
  await writeEdge(client, last, true, [link]);
  expect(invoke.mock.calls.slice(8)).toEqual([['edge_delete', expect.objectContaining({
    relation_type: 'goal_member', base_revision: 1, scope, incident_links: [{ edge_id: link.edge_id, revision: 1 }],
  })]]);
});

it('renders the cached graph read-only with escaped labels and keyboard drill access', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: WorkflowCanvas } = await import('../src/goals/WorkflowCanvas');
  const frame = drill([], goal).frames[0];
  const root = { entityId: goal, kind: 'goal', title: 'Road Trip', revision: 3,
    record: { v: 1, title: 'Road Trip', icon: 'project' } } as const;
  const rows = new Map<string, import('../src/goals/goalNavigation').Summary>([
    [goal, root], [start, { ...root, entityId: start, title: 'Weekend' }],
    [jacket, { entityId: jacket, title: 'Jacket', kind: 'entity' }],
  ]);
  const graph = projectGoal(goal, [first, last, { ...link, props: { v: 1, label: 'Pack & carry', condition: 'if warm' } }],
    new Set(rows.keys()));
  const markup = renderToStaticMarkup(createElement(WorkflowCanvas, {
    library: { online: false, actions: [] } as unknown as import('../src/library/LibraryGate').Library,
    flow: { goal: root, frame, stack: [frame], graph, rows, writable: false } as import('../src/goals/useWorkflow').Workflow,
    picker: vi.fn(), peek: vi.fn(),
  }));
  expect(markup).toContain('Pack &amp; carry');
  expect(markup).toContain('if warm');
  expect(markup).toContain('Drill into Weekend');
  expect(markup).toContain('Read only');
  expect(markup).not.toMatch(/Move Jacket|Remove Jacket|Connect to|Add to Workflow/);
});
