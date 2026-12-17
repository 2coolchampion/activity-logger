import { expect, test } from 'vitest';
import { prepareAuthorizedCanvasItems } from '@activity-logger/core/layout';
import { readPrivacy, togglePrivacy } from '../src/canvas/privacy';
import { initialState as empty, navigate } from '../src/canvas/navigation';
import { peekPath } from '../src/canvas/PeekStack';

const initialState = { ...empty, focusIds: ['field'] };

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

test('recursive Peek path, breadcrumbs, eviction and promotion', () => {
  const path = ['field', 'route', 'private', 'counter'].reduce<string[]>((p, open) => peekPath(p, { open }), []);
  expect(peekPath(path, 'escape')).toEqual(path.slice(0, 3));
  expect(peekPath(path, { depth: 1 })).toEqual(['field']);
  expect(peekPath(path, { allowed: id => id !== 'private' })).toEqual(['field', 'route']);
  const pair = navigate(initialState, { type: 'promote', id: 'light' });
  expect(navigate(pair, { type: 'promote', id: path.at(-1)! }).focusIds).toEqual(['light', 'counter']);
  expect(peekPath(path, 'promote')).toEqual([]);
});

function tabStorage() {
  return {
    getItem(key: string): string | null { return Reflect.get(this, key) ?? null; },
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
}

test.each([false, true])('canvas persists privacy without losing legacy pending edits (pending=%s)', pending => {
  const tab = tabStorage();
  const queue = 'tenant:expiry:entity:primary';
  if (pending) tab.setItem(queue, '[[123]]');
  tab.setItem('text-selection', 'private');
  const storage = () => tab;
  expect(togglePrivacy(readPrivacy(storage), 'streamer', () => {}, storage)).toBe(true);
  expect(readPrivacy(storage).streamer).toBe(true);
  expect(tab.getItem('text-selection')).toBeNull();
  expect(tab.getItem(queue)).toBe(pending ? '[[123]]' : null);
  expect(togglePrivacy(readPrivacy(storage), 'streamer', () => {}, storage)).toBe(true);
  expect(readPrivacy(storage).streamer).toBe(false);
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
    const safe = prepareAuthorizedCanvasItems([{
      kind: 'note', entityId: 'note', title: 'Note', traits: [], body: 'JuniperQuay', updatedAtMs: null,
      spans: [{ startUtf16: 0, endUtf16: 11, startUnicode: 0, endUnicode: 11, spanId: 's', label: '#secret', isSecret: true }],
    }], {
      streamerMode: streamer, scopes: narrow ? ['graph:read'] : ['graph:read', 'graph:read-secret'],
    });
    expect(JSON.stringify(safe)).not.toMatch(/JuniperQuay/);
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
