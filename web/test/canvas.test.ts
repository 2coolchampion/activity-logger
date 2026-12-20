import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { summaries } from '../src/goals/goalNavigation';
import { expect, test } from 'vitest';
import { prepareAuthorizedCanvasItems } from '@activity-logger/core/layout';
import { readPrivacy, togglePrivacy } from '../src/canvas/privacy';
import { initialState as empty, navigate, escapeLayer } from '../src/canvas/navigation';
import { peekGeometry } from '../src/canvas/peekGeometry';
import { peekPath, PeekStack, closeAllShortcut } from '../src/canvas/PeekStack';

const initialState = navigate(empty, { type: 'promote', id: 'field' });

test('promotion replaces only the active center, alongside needs space', () => {
  expect(navigate(initialState, { type: 'promote', id: 'map' }).focusIds).toEqual(['map']);
  const pair = navigate(initialState, { type: 'alongside', id: 'route' });
  expect(pair.focusIds).toEqual(['field', 'route']);
  expect(navigate(pair, { type: 'alongside', id: 'third' })).toEqual(pair);
  const left = navigate(pair, { type: 'activate', id: 'field' });
  const next = navigate(left, { type: 'promote', id: 'map' });
  expect(next.focusIds).toEqual(['map', 'route']);
  const right = navigate(next, { type: 'promote', id: 'route' });
  expect(navigate(right, { type: 'promote', id: 'counter' }).focusIds).toEqual(['map', 'counter']);
  expect(navigate(empty, { type: 'remote', ids: ['map', 'route'] })).toEqual(right);
});

test('withdrawal and refresh never refill closed slots', () => {
  const pair = navigate(initialState, { type: 'alongside', id: 'route' });
  const remaining = navigate(pair, { type: 'privacy', allowed: ['field'] });
  expect(remaining).toEqual(initialState);
  const closed = navigate(remaining, { type: 'close', id: 'field' });
  expect(navigate(closed, { type: 'privacy', allowed: ['field'] })).toEqual(empty);
});

test('Escape only closes the top layer and skips hidden centers during search', () => {
  const search = navigate(initialState, { type: 'query', value: '#journal' });
  expect(escapeLayer(search, true, 2)).toBe('overlay');
  expect(escapeLayer(search, false, 1)).toBe('peek');
  expect(escapeLayer(search, false, 0)).toBe('query');
  expect(navigate(search, { type: 'escape' })).toEqual(initialState);
  expect(escapeLayer(initialState, false, 0)).toBe('center');
  expect(escapeLayer(empty, false, 0)).toBeNull();
});

test('recursive Peek path, breadcrumbs, eviction and promotion', () => {
  const path = ['field', 'route', 'private', 'counter'].reduce<string[]>((p, open) => peekPath(p, { open }), []);
  expect(peekPath(path, 'escape')).toEqual(path.slice(0, 3));
  expect(peekPath(path, { depth: 1 })).toEqual(['field']);
  expect(peekPath(path, { allowed: id => id !== 'private' })).toEqual(['field', 'route']);
  const pair = navigate(initialState, { type: 'promote', id: 'light' });
  expect(navigate(pair, { type: 'promote', id: path.at(-1)! }).focusIds).toEqual(['counter']);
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

test('Peek offers Open alongside only for eligible sources and keeps regular promotion', () => {
  const cards = prepareAuthorizedCanvasItems([{
    kind: 'note', entityId: 'route', title: 'Route', traits: [], body: '', updatedAtMs: null, spans: [],
  }], { streamerMode: false, scopes: ['graph:read'] });
  const peek = (eligible: string) => renderToStaticMarkup(createElement(PeekStack, {
    peeks: { path: ['route'], move() {}, open() {} },
    items: [...summaries(cards).values()], children: () => null, promote() {},
    alongside: (id: string) => id === eligible, openAlongside() {},
  }));
  expect(peek('route')).toContain('Open alongside');
  expect(peek('route')).toContain('Promote to Center Focus');
  expect(peek('other')).not.toContain('Open alongside');
});

test('nested Peek tabs retain their own corner close and share a Close all action', () => {
  const path = ['Road', 'Hill'];
  const html = renderToStaticMarkup(createElement(PeekStack, {
    peeks: { path, move() {}, open() {} },
    items: path.map(title => ({ kind: 'text' as const, title, entityId: title })),
    children: () => null, promote() {},
  }));
  expect(html.match(/class="card-close"[^>]*aria-label="Close Peek"/g)).toHaveLength(2);
  expect(html).toContain('>Close all</button>');
  expect(html).toContain('data-close-clip=""');
  expect(html).toContain('aria-keyshortcuts="Alt+Shift+W Shift+Escape"');
  expect(html).toContain('role="tablist"');
  expect(html.match(/hidden=""/g)).toHaveLength(1);
  expect(peekPath(path, {close: 0})).toEqual(['Hill']);
  expect(peekPath(path, {depth: 0})).toEqual([]);
  expect(html).toContain('title="Hill" tabindex="0" aria-selected="true"');
});

test('Peek anchors inside the origin-side pane and stays on screen without panes', () => {
  const screen = {width: 1600, height: 900};
  const panes = [820, 200].map(left => ({left, top: 80, width: 580, height: 760}));
  const origin = {left: 10, top: 180, width: 140, height: 70};
  const left = peekGeometry(screen, panes, origin);
  expect(left).toMatchObject({left:226, top:150, width:460, height:380});
  const right = peekGeometry(screen, panes, {...origin, left: 1440, top: 810});
  expect(right.left + right.width).toBe(1374);
  expect(right.top + right.height).toBe(814);
  const small = peekGeometry({width:320,height:640}, [], origin);
  expect(small.left).toBe(8);
  expect(small.width).toBe(304);
});

test('Close all accepts Shift+Escape and Alt+Shift+W while plain Escape remains one level', () => {
  const hit = (event: Partial<KeyboardEvent>) => closeAllShortcut(event as KeyboardEvent);
  expect(hit({shiftKey:true, key:'Escape'})).toBe(true);
  expect(hit({altKey:true, shiftKey:true, code:'KeyW'})).toBe(true);
  expect(hit({key:'Escape',shiftKey:false})).toBe(false);
  expect(hit({key:'Escape',shiftKey:true,isComposing:true})).toBe(false);
});
