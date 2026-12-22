import { expect, test } from 'vitest';
import {
  centerOriginLayoutEngine as layout, compactDateBuckets,
  railLayoutEngine, searchCanvas,
  type LayoutInput, type LayoutResult, type Candidate,
} from '../src/layout/index.ts';

const candidates: Candidate[] = Array.from({ length: 100 }, (_, i) => ({
  entityId: String(i), updatedAtMs: 100 - i,
}));
const input: LayoutInput = {
  viewport: { width: 1920, height: 900, padding: 20, chPx: 10 },
  mode: 'focus', focusIds: ['0'], candidates,
};
function disjoint(result: LayoutResult) {
  result.placements.forEach((a, i) => {
    expect(a.order).toBe(i);
    for (const b of result.placements.slice(i + 1)) {
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    }
  });
}

test('swapping ephemeral layouts leaves content and reading order untouched', () => {
  const original = structuredClone(input);
  const result = layout(input);
  expect(layout(input)).toEqual(result);
  expect(railLayoutEngine(input).placements).not.toEqual(result.placements);
  expect(input).toEqual(original);
  expect(result.placements[0]).toMatchObject({ width: 660, height: 860, y: 20, x: 630 });
  expect(new Set(result.placements.map(p => p.lod))).toEqual(new Set(['focus', 'card', 'preview']));
  expect([...result.placements.map(p => p.entityId), ...result.overflowIds]).toEqual(candidates.map(c => c.entityId));
  disjoint(result);
});

test('two flexible panes, narrow screens and fixed aspect ratios', () => {
  const pair = { ...input, focusIds: ['0', '1', '2'] };
  expect(layout(pair).focusIds).toEqual(['0', '1']);
  for (const [maxFocusSlots, expected] of [[0, ['0']], [1, ['0']], [3, ['0', '1']]] as const) {
    const result = layout({ ...pair, maxFocusSlots });
    expect(result.focusIds).toEqual(expected);
    expect(result.placements.filter(p => p.slot === 'center').map(p => p.entityId)).toEqual(expected);
  }
  for (const width of [320, 800, 1254, 1350, 1800, 2400]) {
    const result = layout({ ...pair, viewport: { ...input.viewport, width } });
    for (const box of result.placements.slice(0, 2)) {
      expect(box.height).toBe(860);
      expect(box.width).toBe(Math.min((width - 54) / 2, 660));
    }
    disjoint(result);
  }
  const app: Candidate = { entityId: 'app', aspectRatio: 1.5, minWidth: 300, minHeight: 240 };
  const result = layout({ ...input, candidates: [app, ...candidates], focusIds: ['app', '0'] });
  const box = result.placements[0]!;
  expect(box.width / box.height).toBe(1.5);
  expect(box.width).toBeGreaterThanOrEqual(300);
  expect(box.height).toBeGreaterThanOrEqual(240);
  disjoint(result);
});

test('visible slots stay stable across edits until focus changes', () => {
  const previousLayout = layout(input);
  const updated = candidates.toReversed();
  updated[0] = { entityId: '99', updatedAtMs: 200 };
  const next = { ...input, previousLayout, candidates: updated };
  expect(layout(next).placements).toEqual(previousLayout.placements);
  expect(layout({ ...next, focusIds: ['3'] }).placements[1]!.entityId).toBe('99');
  expect(layout({ ...next, viewport: { width: 500, height: 600 } }).placements).toHaveLength(1);
});

const now = Date.parse('2026-03-09T05:00Z');
const items = [
  { entityId: '0', title: 'Trail', body: 'June', traits: [{ name: 'Journal' }, { name: 'Project' }], updatedAtMs: now },
  { entityId: '1', title: 'Count', body: '', traits: [{ name: 'project' }], updatedAtMs: now - 86400000 },
  { entityId: '2', title: 'Old', body: '', traits: [] },
];

test('lexical facets, trait grouping and calendar boundaries across DST', () => {
  expect(searchCanvas(items, 'TRAIl #journal june').hits).toEqual([items[0]]);
  expect(searchCanvas(items.toReversed(), 'trait:project').clusters).toEqual([{ key: 'project', entityIds: ['0', '1'] }]);
  const searchClusters = searchCanvas(items.toReversed(), '').clusters;
  const compactBuckets = compactDateBuckets(items.toReversed(), now, 'America/New_York');
  expect(compactBuckets.map(g => g.entityIds)).toEqual([['0'], ['1'], ['2']]);
  for (const mode of ['search-cluster', 'compact-list'] as const) {
    const result = layout({ ...input, mode, searchClusters, compactBuckets });
    expect(result.placements.map(p => p.entityId)).toEqual(mode === 'compact-list' ? ['0', '1', '2'] : ['0', '2', '1']);
    disjoint(result);
  }
});
