import { expect, test } from 'vitest';
import { wouldCreateCycle } from '../src/index.ts';

const edges = [{ source_id: 'a', target_id: 'b' }, { source_id: 'b', target_id: 'c' }];

test('only a path from child back to parent closes a cycle', () => {
  expect(wouldCreateCycle(edges, 'a', 'a')).toBe(true);
  expect(wouldCreateCycle(edges, 'c', 'a')).toBe(true);
  expect(wouldCreateCycle(edges, 'a', 'c')).toBe(false);
  expect(wouldCreateCycle([...edges, { source_id: 'c', target_id: 'a' }], 'd', 'a')).toBe(false);
});
