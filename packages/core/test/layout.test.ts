import { expect, test } from 'vitest';
import {
  centerOriginLayoutEngine as layout, compactDateBuckets, prepareAuthorizedCanvasItems,
  railLayoutEngine, rankCandidates, searchCanvas,
  type CanvasItem, type LayoutInput, type LayoutResult, type RankedCandidate,
} from '../src/layout/index.ts';

const rankedCandidates: RankedCandidate[] = Array.from({ length: 100 }, (_, i) => ({
  entityId: String(i), score: 10 - i / 1000, kind: 'note', body: 'Original ' + i,
}));
const input: LayoutInput = {
  viewport: { width: 1920, height: 900, padding: 20, chPx: 10 },
  mode: 'focus', focusIds: ['0'], rankedCandidates,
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
  expect(new Set(result.placements.map(p => p.lod))).toEqual(new Set(['focus', 'card', 'preview', 'candy']));
  expect([...result.placements.map(p => p.entityId), ...result.overflowIds]).toEqual(rankedCandidates.map(c => c.entityId));
  disjoint(result);
});

test('two intrinsic notes, narrow screens, and minimum Mini-App inputs', () => {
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
  const app: RankedCandidate = { kind: 'mini-app', entityId: 'app', score: 1, aspectRatio: 1.5, minWidth: 300, minHeight: 240 };
  const result = layout({ ...input, rankedCandidates: [app, ...rankedCandidates], focusIds: ['app', '0'] });
  const box = result.placements[0]!;
  expect(box.width / box.height).toBe(1.5);
  expect(box.width).toBeGreaterThanOrEqual(300);
  expect(box.height).toBeGreaterThanOrEqual(240);
  disjoint(result);
});

test('fixed time ranking bounds affinity, decays recency and breaks ties by date then ID', () => {
  const items = ['b', 'a', 'fresh', 'pin', 'open', 'today', 'yesterday', 'edge'].map(entityId => ({
    entityId, kind: 'note' as const, pinned: entityId === 'pin', fresh: entityId === 'fresh',
    updatedAtMs: entityId === 'today' ? 86400000 : entityId === 'yesterday' ? 0 : null,
  }));
  const request = { items, focusIds: ['x'], edges: [{ from: 'edge', to: 'x' }],
    coOpenAffinities: [{ from: 'x', to: 'open', count: 10000 }], nowMs: 86400000 };
  const result = rankCandidates(request);
  expect(result).toEqual(rankCandidates({ ...request, items: [...items].reverse() }));
  expect(result.map(c => c.entityId)).toEqual(['edge', 'today', 'yesterday', 'open', 'pin', 'fresh', 'a', 'b']);
  expect(result[2]!.score).toBe(result[1]!.score / 2);
  expect(rankCandidates({ ...request, weights: { recency: 0 } }).slice(4, 6).map(c => c.entityId))
    .toEqual(['today', 'yesterday']);
});

test('hysteresis keeps visible slots through drift and prose edits until a meaningful update', () => {
  const previousLayout = layout(input);
  const drift = rankedCandidates.map((item, i) => ({ ...item, score: 10 + i / 1000, body: 'Edited' })).reverse();
  const next = { ...input, previousLayout, rankedCandidates: drift };
  expect(layout(next).placements).toEqual(previousLayout.placements);
  expect(layout({ ...next, focusIds: ['3'] }).placements[1]!.entityId).toBe('99');
  expect(layout({ ...next, viewport: { width: 500, height: 600 } }).placements).toHaveLength(1);
  drift[0]!.score = 20;
  expect(layout(next).placements[1]!.entityId).toBe('99');
});

const now = Date.parse('2026-03-09T05:00Z');
const items: CanvasItem[] = [
  { entityId: '0', kind: 'note', title: 'Trail', body: 'June', pinned: true, traits: ['Journal', 'Project'], updatedAtMs: now },
  { entityId: '1', kind: 'mini-app', title: 'Count', body: '', traits: ['project'], updatedAtMs: now - 86400000 },
  { entityId: '2', kind: 'note', title: 'Old', body: '', traits: [] },
];
const safe = prepareAuthorizedCanvasItems(items, { scopes: ['graph:read'] });

test('lexical facets, trait grouping and calendar boundaries across DST', () => {
  expect(searchCanvas(safe, 'TRAIl #journal june is:pinned').hits).toEqual([safe[0]]);
  expect(searchCanvas(safe, 'kind:mini-app').hits).toEqual([safe[1]]);
  expect(searchCanvas(safe, 'trait:project').clusters).toEqual([{ key: 'project', entityIds: ['0', '1'] }]);
  const searchClusters = searchCanvas(safe, '').clusters;
  const compactBuckets = compactDateBuckets(safe, now, 'America/New_York');
  expect(compactBuckets.map(g => g.entityIds)).toEqual([['0'], ['1'], ['2']]);
  for (const mode of ['search-cluster', 'compact-list'] as const) {
    const result = layout({ ...input, mode, searchClusters, compactBuckets });
    expect(result.placements.map(p => p.entityId)).toEqual(mode === 'compact-list' ? ['0', '1', '2'] : ['0', '2', '1']);
    disjoint(result);
  }
});

test('restricted projections drop secrets, hidden traits, labels and excluded IDs before matching or selection', () => {
  const span = { spanId: 's', label: '#secret', isSecret: false, startUtf16: 2, endUtf16: 8, startUnicode: 1, endUnicode: 7 };
  const source = [
    { ...items[0]!, body: '🚀hidden!', spans: [span], traits: [{ name: 'hidden', isSecret: true }] },
    { ...items[1]!, title: 'hidden', traits: ['#secret'] },
    { ...items[2]!, isSecret: true, title: 'hidden' }, { ...items[2]!, entityId: 'excluded' },
  ];
  const scopes = ['graph:read', 'graph:read-secret'];
  expect(searchCanvas(prepareAuthorizedCanvasItems(source, { scopes }), 'hidden').hits).toHaveLength(3);
  expect(prepareAuthorizedCanvasItems(source, { scopes: scopes.slice(1) })).toEqual([]);
  for (const policy of [{ scopes, streamerMode: true }, { scopes: ['graph:read'] }]) {
    const projection = prepareAuthorizedCanvasItems(source, { ...policy, excludedEntityIds: ['excluded'] });
    expect(projection).toHaveLength(1);
    expect(projection[0]!.body.slice(2)).toBe('[REDACTED]!');
    expect(JSON.stringify(projection)).not.toMatch(/hidden|secret|excluded/);
    expect(searchCanvas(projection, 'hidden')).toEqual({ hits: [], clusters: [] });
  }
});
