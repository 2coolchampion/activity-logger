import { centerOriginLayoutEngine } from '@activity-logger/core/layout';
import type { GraphEntityDetail } from '@activity-logger/core';
import { candidates, discovery, traitValue } from '../src/entities';
import { canOpenAlongside } from '../src/canvas/Alongside';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { initialState as empty, navigate, dismissShortcuts } from '../src/canvas/navigation';
import { peekGeometry } from '../src/canvas/peekGeometry';
import { peekPath, PeekStack } from '../src/canvas/PeekStack';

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
});

function entity(id: string, updated_at = 0): GraphEntityDetail {
  return { id, title: id, traits: {}, is_root: false, plain_text: '', revision: 0, created_at: 0,
    updated_at, last_opened_at: null, blob: null, children: [], backlinks: [] };
}

test('discovery orders recent opens with edit fallback and isolates roots', () => {
  const root = { ...entity('root', 4), is_root: true };
  const old = { ...entity('old'), last_opened_at: 6 };
  const { recent, roots } = discovery([root, entity('z', 5), old, entity('a', 5)]);
  expect(recent.map(item => item.id)).toEqual(['old', 'a', 'z', 'root']);
  expect(roots).toEqual([root]);
});

test('both link directions precede newer unrelated tiles in the layout, with stable ties', () => {
  const active = entity('focus');
  const link = (id: string) => ({ entity: entity(id, 1), edge_id: id, relation: 'contains', edge_created_at: 0 });
  active.children = [link('child')];
  active.backlinks = [link('parent')];
  const items = [active, entity('z', 5), entity('parent', 1), entity('a', 5), entity('child', 1), entity('latest', 8)];
  const layout = centerOriginLayoutEngine({ candidates: candidates(items, active), focusIds: [active.id],
    viewport: { width: 1440, height: 900 }, mode: 'focus' });
  expect(layout.placements.map(p => p.entityId)).toEqual(['focus', 'child', 'parent', 'latest', 'a', 'z']);
});

test('traits parse JSON primitives and preserve other trimmed text', () => {
  expect([' ts ', ' true ', 'null', '0', '"true"', '[1]', ''].map(traitValue))
    .toEqual(['ts', true, null, 0, 'true', '[1]', '']);
});

test('only one distinct pane can be added, and closing it restores the first', () => {
  const pair = navigate(initialState, { type: 'alongside', id: 'route' });
  expect(canOpenAlongside(initialState.focusIds, 'route')).toBe(true);
  expect(canOpenAlongside(initialState.focusIds, 'field')).toBe(false);
  expect(canOpenAlongside(pair.focusIds, 'other')).toBe(false);
  expect(navigate(pair, { type: 'close', id: 'route' })).toEqual(initialState);
});

test('dismiss shortcuts defer to the dialog and keep editing, peek and canvas layers separate', () => {
  const close = () => {}, pop = () => {}, clear = () => {};
  const bindings = (palette: boolean, depth: number, active: string | null) =>
    dismissShortcuts(palette, depth, active, close, pop, clear).filter(row => row.options.enabled);
  expect(bindings(true, 2, 'field')).toEqual([]);
  const stack = bindings(false, 2, 'field');
  expect(stack.map(row => [row.hotkey, row.callback])).toEqual([
    ['Escape', pop], ['Shift+Escape', clear], ['Alt+Shift+W', clear],
  ]);
  expect(stack.every(row => row.options.ignoreInputs && row.options.requireReset && row.options.meta.name)).toBe(true);
  expect(bindings(false, 0, 'field').map(row => row.callback)).toEqual([close]);
  expect(bindings(false, 0, null)).toEqual([]);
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

test('Peek offers Open alongside only for eligible entities and keeps regular promotion', () => {
  const peek = (eligible: string) => renderToStaticMarkup(createElement(PeekStack, {
    peeks: { path: ['route'], move() {}, open() {} },
    items: [entity('route')], children: () => null, promote() {},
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
    items: path.map(title => entity(title)),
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
