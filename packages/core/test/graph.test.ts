import { expect, test } from 'vitest';
import { compareEntities, neighbors, wouldCreateCycle } from '../src/index.ts';

const edges = [{ parentId: 'a', childId: 'b' }, { parentId: 'b', childId: 'c' }];

test('only a path from child back to parent closes a cycle', () => {
  expect(wouldCreateCycle(edges, 'a', 'a')).toBe(true);
  expect(wouldCreateCycle(edges, 'c', 'a')).toBe(true);
  expect(wouldCreateCycle(edges, 'a', 'c')).toBe(false);
  expect(wouldCreateCycle([...edges, { parentId: 'c', childId: 'a' }], 'd', 'a')).toBe(false);
});

test('entities and direct neighbors sort newest first with stable ID ties', () => {
  const items = ['d', 'c', 'b', 'a'].map(entityId => ({
    entityId, title: entityId, body: '', traits: [], updatedAtMs: entityId === 'd' ? 2 : 1,
  }));
  expect(items.toSorted(compareEntities).map(item => item.entityId)).toEqual(['d', 'a', 'b', 'c']);
  const links = [...edges, ...edges, { parentId: 'b', childId: 'd' }];
  expect(neighbors('b', items, links).map(item => item.entityId)).toEqual(['d', 'a', 'c']);
  expect(neighbors('b', items.toReversed(), links.toReversed())).toEqual(neighbors('b', items, links));
});
