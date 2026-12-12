import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { loroEngine } from '@activity-logger/text-stream';
import {
  centerOriginLayoutEngine, prepareAuthorizedCanvasItems, rankCandidates, searchCanvas,
} from '@activity-logger/core/layout';
import { modeKey, restoreTextMode, selectedKey } from '../src/text-access';
import { readPrivacy, togglePrivacy } from '../src/canvas/privacy';
import { coOpenHistory } from '../src/canvas/co-open-store';
import { edges, initialState, navigate, sampleJournal } from '../src/canvas/journal';

const nowMs = 1781000000000;
const scopes = ['graph:read', 'graph:read-secret'];

test('co-open pairs persist across connections and concurrent reversed opens count once each', async () => {
  const name = 'canvas-test';
  await Promise.all([coOpenHistory(['field', 'map'], name), coOpenHistory(['map', 'field'], name)]);
  const coOpenAffinities = await coOpenHistory(undefined, name);
  expect(coOpenAffinities).toEqual([{ from: 'field', to: 'map', count: 2 }]);
  const ranked = rankCandidates({ items: sampleJournal(nowMs), nowMs, edges: [], focusIds: ['field'], coOpenAffinities });
  expect(ranked.find(item => item.entityId === 'map')!.score).toBeGreaterThan(ranked.find(item => item.entityId === 'tide')!.score);
});

test('resize reflows Candy rows while retaining periphery order across the co-open update', () => {
  const focusIds = ['field', 'route'];
  const source = { items: sampleJournal(nowMs), focusIds, edges, nowMs };
  const input = {
    mode: 'focus' as const, focusIds, viewport: { width: 2000, height: 851 },
    rankedCandidates: rankCandidates({ ...source, coOpenAffinities: [] }),
  };
  const previousLayout = centerOriginLayoutEngine(input);
  const settled = {
    ...input, previousLayout,
    rankedCandidates: rankCandidates({ ...source, coOpenAffinities: [{ from: 'field', to: 'route', count: 1 }] }),
  };
  expect(centerOriginLayoutEngine(settled)).toEqual(previousLayout);
  const resized = centerOriginLayoutEngine({ ...settled, viewport: { width: 2100, height: 791 } });
  expect(resized.placements.map(p => p.entityId)).toEqual(previousLayout.placements.map(p => p.entityId));
  const heightOnly = centerOriginLayoutEngine({ ...input, previousLayout, viewport: { width: 2000, height: 791 } });
  for (const id of ['sky', 'wind']) {
    const [before, shorter, after] = [previousLayout, heightOnly, resized].map(layout =>
      layout.placements.find(p => p.entityId === id)!);
    expect(after.y).not.toBe(before.y);
    expect(after.y).toBe(shorter.y);
    expect(after.x - before.x).toBe(50);
  }
});

test('Cmd+K and compact mode retain the focus pair until explicit promotion', () => {
  const pair = navigate(initialState, { type: 'promote', id: 'route' });
  const search = navigate(pair, { type: 'query', value: '#journal' });
  expect(search.mode).toBe('search-cluster');
  expect(navigate(search, { type: 'query', value: '' })).toEqual(pair);
  const compact = navigate(search, { type: 'toggle' });
  expect(compact.mode).toBe('compact-list');
  const edited = navigate(compact, { type: 'query', value: '#journal ferry' });
  expect(edited).toEqual({ ...compact, query: '#journal ferry' });
  expect(navigate(edited, { type: 'query', value: '' })).toEqual(pair);
  expect(navigate(compact, { type: 'escape' })).toEqual(pair);
  expect(navigate(compact, { type: 'promote', id: 'counter' }).focusIds).toEqual(['route', 'counter']);
});

test('restricting access removes focused private and excluded entities even during search', () => {
  const pair = { focusIds: ['private', 'map'], mode: 'search-cluster' as const, query: 'AmberVault' };
  const restricted = navigate(pair, { type: 'privacy', allowed: ['field', 'route'] });
  expect(restricted).toEqual(initialState);
  expect(navigate(restricted, { type: 'escape' })).toEqual(initialState);
});

test('prose edits preserve placements and move the secret anchor before protected search and Candy', () => {
  const items = sampleJournal(nowMs);
  const field = items[0];
  const stream = loroEngine.create();
  function render(streamerMode: boolean, access: string[]) {
    const projection = prepareAuthorizedCanvasItems(items, { scopes: access, streamerMode });
    const rankedCandidates = rankCandidates({ items: projection, nowMs, edges, coOpenAffinities: [], focusIds: ['field'] });
    const layout = centerOriginLayoutEngine({ ...initialState, viewport: { width: 1600, height: 600 }, rankedCandidates });
    const candy = layout.placements.filter(p => p.lod === 'candy').map(p => projection.find(item => item.entityId === p.entityId)?.title);
    return { projection, layout, candy };
  }
  try {
    stream.replace(0, 0, field.body);
    stream.promote(field.spans![0]);
    const before = render(false, scopes);
    stream.replace(0, 0, '🚀 New line\n');
    const { plainText, spans } = stream.project();
    items[0] = { ...field, body: plainText, spans };
    expect(render(false, scopes).layout).toEqual(before.layout);
    for (const { projection, candy } of [render(true, scopes), render(false, ['graph:read'])]) {
      expect(candy.length).toBeGreaterThan(0);
      expect(projection[0].body).toContain('Meet at [REDACTED] before');
      expect(JSON.stringify({ projection, candy })).not.toMatch(/JuniperQuay|AmberVault|CobaltOrchid/);
      for (const query of ['JuniperQuay', 'AmberVault', 'CobaltOrchid', '#secret'])
        expect(searchCanvas(projection, query).clusters).toHaveLength(0);
    }
  } finally { stream.dispose(); }
});

function tabStorage() {
  return {
    getItem(key: string): string | null { return Reflect.get(this, key) ?? null; },
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
}

test.each([false, true])('canvas masks live text in the same tab without losing pending edits (pending=%s)', pending => {
  const tab = tabStorage();
  const queue = 'tenant:expiry:entity:primary';
  if (pending) tab.setItem(queue, '[[123]]');
  tab.setItem(selectedKey, 'private');
  const storage = () => tab;
  expect(togglePrivacy(readPrivacy(storage), 'streamer', () => {}, storage)).toBe(true);
  if (!pending) expect(tab.getItem(modeKey)).toBe('1');
  expect(readPrivacy(storage).streamer).toBe(true);
  expect(restoreTextMode(tab)).toBe(true);
  expect(tab.getItem(selectedKey)).toBeNull();
  expect(tab.getItem(queue)).toBe(pending ? '[[123]]' : null);
  expect(togglePrivacy(readPrivacy(storage), 'streamer', () => {}, storage)).toBe(true);
  expect(restoreTextMode(tab)).toBe(false);
});

test.each(['streamer', 'narrow'] as const)('%s redacts before a failing tab write', key => {
  const tab = tabStorage();
  const events: string[] = [];
  tab.setItem = () => {
    events.push('write');
    throw new DOMException('Storage full', 'QuotaExceededError');
  };
  const storage = () => tab;
  const saved = togglePrivacy(readPrivacy(storage), key, ({ streamer, narrow }) => {
    const safe = prepareAuthorizedCanvasItems(sampleJournal(nowMs), {
      streamerMode: streamer, scopes: narrow ? ['graph:read'] : scopes,
    });
    expect(JSON.stringify(safe)).not.toMatch(/JuniperQuay|AmberVault|CobaltOrchid/);
    expect(safe[0].body).toContain('[REDACTED]');
    events.push('redacted');
  }, storage);
  expect(saved).toBe(false);
  expect(events).toEqual(['redacted', 'write']);
});

test('inaccessible tab storage starts masked and narrowed', () => {
  expect(readPrivacy(() => { throw new DOMException('Denied', 'SecurityError'); }))
    .toEqual({ streamer: true, narrow: true });
});
