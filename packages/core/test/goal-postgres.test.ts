import { expect, test } from 'vitest';
import type { GoalLink, GoalMember } from '../src/workspace/index.ts';
import { op, workspaceFixture } from './workspace-fixture.ts';

test('shared members retain independent scope, position, connectors and privacy across pages', async ctx => {
  const { call, create, document, auth } = await workspaceFixture(ctx);
  const goal = async (title: string) =>
    (await document('#goal', { v: 1, title, icon: 'project' })).entity_id;
  const road = await goal('Road Trip'), cold = await goal('Cold Weather');
  const jacket = await create(), start = await create();
  const member = (source_id: string, target_id: string, x = 0) => ({
    source_id, target_id, scope: 'entity:' + source_id, relation_type: 'goal_member',
    props: { v: 1, x, y: 5 },
  });
  const insert = (input: object) => call('edge_create', { ...op(), ...input });
  const list = async (goal_id: string, caller = auth) => {
    const members: (GoalMember & { links: GoalLink[] })[] = [];
    let after: string | undefined;
    let seq: number | undefined;
    do {
      const page = await call('workspace_list', { kind: 'goal-members', goal_id, limit: 25, after }, caller);
      seq ??= Number(page.seq);
      expect(page.seq).toEqual(seq);
      members.push(...page.records as typeof members);
      after = page.next as string | undefined;
    } while (after);
    return members;
  };
  for (const [goalId, x, label, condition] of [
    [road, 80, 'Collect', 'if gas tank is low'],
    [cold, -10, 'Pack', 'if weather is warm'],
  ] as const) {
    await insert(member(goalId, jacket, x));
    await insert(member(goalId, start));
    await insert({
      source_id: start, target_id: jacket, scope: 'entity:' + goalId, relation_type: 'goal_link',
      props: { v: 1, label, condition },
    });
  }
  const child = await goal('Route'), grandchild = await goal('Stops');
  await insert(member(road, child));
  await insert(member(child, grandchild));
  await expect(insert(member(grandchild, road))).rejects.toThrow('GOAL_CYCLE');
  for (let i = 0; i < 49; i++) await insert(member(road, await create(), i));
  const update = { ...member(road, jacket, 90), base_revision: 1 };
  await call('edge_update', { ...op(), ...update });
  await expect(call('edge_update', { ...op(), ...update })).rejects.toMatchObject({ status: 409 });
  const trip = await list(road);
  expect(new Set(trip.map(m => m.target_id)).size).toBe(52);
  expect(trip.find(m => m.target_id === jacket)?.props.x).toBe(90);
  expect(trip.flatMap(m => m.links)).toMatchObject([{ props: { label: 'Collect', condition: 'if gas tank is low' } }]);
  const weather = await list(cold);
  expect(weather.find(m => m.target_id === jacket)?.props.x).toBe(-10);
  expect(weather.flatMap(m => m.links)).toMatchObject([{ props: { label: 'Pack', condition: 'if weather is warm' } }]);
  // A denied scope withdraws even shared endpoints from every Workflow.
  expect(await list(cold, { ...auth, excludedEntityIds: [road] })).toEqual([]);
  await call('trait_set', { ...op(), entity_id: jacket, trait_name: '#secret', data: {} });
  for (const id of [road, cold]) {
    const visible = await list(id);
    expect(visible.some(m => m.target_id === jacket)).toBe(false);
    expect(visible.flatMap(m => m.links)).toEqual([]);
  }
}, 60000);
