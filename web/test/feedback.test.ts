import { ActivePanelIndicator, cornerGeometry } from '../src/canvas/ActivePanelIndicator';
import { previewHover, replacementTarget } from '../src/canvas/PaneReplacementCue';
import { initialState, navigate } from '../src/canvas/navigation';
import { alongsidePicker, AlongsideButton } from '../src/canvas/Alongside';
import { expect, test, vi } from 'vitest';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { actionRegistry, splitAction } from '../src/commands/actions';
import { CommandPalette } from '../src/commands/CommandPalette';
import { selectionScroll, stageViewport } from '../src/canvas/viewport';
import { readFileSync } from 'node:fs';

function css(file: string) {
  return readFileSync(new URL('../src/' + file + '.css', import.meta.url), 'utf8');
}
const palette = css('commands/palette');

function render(mode: ComponentProps<typeof CommandPalette>['mode'], query = '') {
  const registry = actionRegistry();
  registry.registerAction(splitAction(() => {}, true));
  return renderToStaticMarkup(createElement(CommandPalette, {
    mode, query, registry,
    results: query ? [] : [{ entityId: 'a', title: 'Journal', body: '', traits: [] }],
    alongside: () => true, select() {}, choose() {}, close() {}, change() {}, switchMode() {},
  }));
}

test('the same fixed top, tabs, input and scrolling body serve empty and populated palette modes', () => {
  for (const html of [render('Actions', 'f'), render('Actions', 'fa'), render('Search'), render('Search', 'missing'),
    render('Second note')]) {
    expect(html.match(/<dialog/g)).toHaveLength(1);
    const top = html.split('palette-head')[0];
    expect(top).toMatch(/Command palette.*palette-search.*<svg.*palette-input.*card-close.*palette-effects.*<canvas.*search-glint.*search-caret/s);
    expect(top.match(/class="palette-input"/g)).toHaveLength(1);
    expect(top).not.toContain('<kbd>');
    expect(html).toContain('palette-body');
  }
  expect(palette).toMatch(/Command palette.*\[open\][^}]*inset-block: 12dvh auto;[^}]*margin-block: 0;/);
  expect(palette).toMatch(/\.palette-body [^}]*overflow-y: auto;[^}]*transition: height/);
});

test('only empty Search shows No matches, inside the visible results panel', () => {
  const [header, body] = render('Search', 'missing').split('class="palette-body"');
  expect(header).not.toContain('No matches');
  expect(body).toMatch(/^><div class="palette-content">.*role="status">No matches</s);
  expect(render('Search')).not.toContain('No matches');
  for (const mode of ['Actions', 'Second note'] as const) {
    expect(render(mode, 'missing')).not.toContain('No matches');
  }
  expect(render('Actions', 'missing')).toContain('No actions found');
  expect(readFileSync(new URL('../src/canvas/CanvasWorkspace.tsx', import.meta.url), 'utf8')).not.toContain('No matches');
});

test('palette panels nest rounded items concentrically', () => {
  const tokens = css('styles');
  expect(tokens).toContain('--radius-xl: 24px');
  expect(tokens).toContain('--radius-md: 12px');
  expect(palette).toMatch(/\.palette-body \{[^}]*--panel-inset: calc\(var\(--radius-xl\) - var\(--radius-md\)\);[^}]*border-radius: var\(--radius-xl\);[^}]*border: 0;/);
  expect(palette).toMatch(/\.palette-content \{[^}]*padding: var\(--panel-inset\);/);
  expect(palette).toMatch(/\[role=option\] \{[^}]*border-radius: var\(--radius-md\)/);
  expect(palette).not.toMatch(/\[role=listbox\] \{[^}]*margin/);
});

test('each tab group has one floating surface and one sliding selection', () => {
  for (const mode of ['Search', 'Actions'] as const) {
    const header = render(mode).split('palette-head')[1].split('palette-body')[0];
    expect(header.match(/class="palette-tabs"/g)).toHaveLength(1);
    expect(header.match(/class="palette-indicator"/g)).toHaveLength(1);
    expect(header.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(header).not.toContain('mode-switch');
  }
  expect(render('Second note')).not.toContain('palette-tabs');
  expect(palette).toContain('.palette-search, .palette-head { height: 48px; flex: none; }');
  expect(palette).toMatch(/\.palette-search, \.palette-head, \.palette-body \{[^}]*border-radius: var\(--radius-pill\)/);
  expect(palette).toMatch(/\.palette-head \{[^}]*padding: 4px;/);
  expect(palette).toMatch(/\.palette-tabs \{[^}]*align-self: stretch;[^}]*overflow-x: auto;/);
  expect(palette).toMatch(/\.palette-indicator \{[^}]*border-radius: var\(--radius-pill\)/);
  expect(palette).toMatch(/\.palette-indicator \{[^}]*transition: transform [^}]*width /);
  expect(palette).toMatch(/prefers-reduced-motion: reduce[^@]*\.palette-indicator \{ transition: none/);
});

test('split command needs no prior selection and the second picker offers only direct opening', () => {
  const registry = actionRegistry();
  const open = vi.fn();
  const remove = registry.registerAction(splitAction(open, true));
  for (const term of ['side', 'side-by-side', 'split', 'alongside', 'two'])
    expect(registry.match(term).map(row => row.label)).toEqual(['Open a note side-by-side']);
  expect(registry.dispatch('alongside')).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  remove();
  registry.registerAction(splitAction(open, false));
  expect(registry.match('side')).toEqual([]);
  expect(render('Search')).toContain('Open alongside');
  expect(render('Second note')).toContain('Journal');
  expect(render('Second note')).not.toContain('Peek');
});

test('padded layout keeps fitting cards stationary and scrolls selections clear of both overlays', () => {
  const view = stageViewport(1280, 720, { paddingTop: '72px', paddingBottom: '56px' });
  expect(view.height).toBe(592);
  expect(selectionScroll({ y: 16, height: 560 }, 0, view.height)).toBe(0);
  expect(selectionScroll({ y: 500, height: 126 }, 0, view.height)).toBe(460);
  expect(selectionScroll({ y: 500, height: 126 }, 460, view.height)).toBe(460);
  expect(selectionScroll({ y: 16, height: 126 }, 460, view.height)).toBe(0);
});

test('active slots and selections cannot claim the keyboard ring', () => {
  for (const sheet of [css('canvas/canvas'), palette]) {
    for (const [, selector, rules] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      if (/var\(--(?:focus-outline|accent-focus)\)/.test(rules) && selector.trim() !== '.panel-handles')
        expect(selector).toContain(':focus-visible');
  }
});

test('the picker only admits a different entity when one pane is open', () => {
  const rows = new Map(['a', 'b'].map(entityId => [entityId, { entityId, title: entityId, body: '', traits: [] }]));
  const split = alongsidePicker(['a'], rows);
  expect(split.results('').map(row => row.entityId)).toEqual(['b']);
  expect(split.results('nothing')).toEqual([]);
  expect(split.accepts('missing')).toBe(false);
  expect(alongsidePicker(['a', 'b'], rows).available).toBe(false);
  expect(alongsidePicker([], rows).available).toBe(false);
});

test('palette delegates root close and child back to the hidden magnetic panel button', () => {
  for (const mode of ['Search', 'Actions', 'Second note'] as const) {
    const html = render(mode);
    const label = mode === 'Second note' ? 'Back to Actions' : 'Close palette';
    expect(html).toContain('data-panel="true" class="card-close" aria-label="' + label + '"');
    expect(html).not.toContain('<kbd>Esc</kbd>');
  }
  expect(css('canvas/CardClose')).toMatch(/\.card-close\s*\{[^}]*opacity: 0;[^}]*pointer-events: none/);
});

test('palette keeps a fixed gap above the anchored input', () => {
  expect(palette).toContain('min(var(--palette-width, 580px), calc(100vw - 32px))');
  expect(palette).toContain('transition: width 220ms');
  expect(palette).toMatch(/Command palette.*\[open\][^}]*gap: 10px;[^}]*background: transparent/);
  expect(palette).toMatch(/body:has.*palette-trigger[^}]*opacity: 0/);
  expect(render('Search').split('palette-head')[0]).not.toContain('<kbd>');
});

test('replacement cue follows the active slot for new candidates only, including during Search', () => {
  const one = navigate(initialState, { type: 'promote', id: 'a' });
  expect(replacementTarget(one, 'c')).toBeNull();
  const pair = navigate(one, { type: 'alongside', id: 'b' });
  expect(replacementTarget(pair)).toBeNull();
  expect(replacementTarget(pair, 'a')).toBeNull();
  expect(replacementTarget(pair, 'b')).toBeNull();
  expect(replacementTarget(pair, 'c')).toBe('b');
  const left = navigate(pair, { type: 'activate', id: 'a' });
  expect(replacementTarget(navigate(left, { type: 'query', value: 'c' }), 'c')).toBe('a');
  const handles = renderToStaticMarkup(createElement(ActivePanelIndicator, {
    isActive: true, paneCount: 2, replacing: replacementTarget(left, 'c') === 'a',
  }));
  expect(handles.match(/stroke-dasharray="126 126"/g)).toHaveLength(4);
  expect(handles).not.toMatch(/Click to|replace/i);
  expect(css('canvas/canvas')).not.toMatch(/replacement-cue|replace-word/);
});

test('the shared split button highlights the appended right slot and reveals its accessible label', () => {
  const html = renderToStaticMarkup(createElement(AlongsideButton, { open() {} }));
  expect(html).toContain('aria-label="Open alongside"');
  expect(html).toContain('class="split-right"');
  expect(render('Search')).toContain('class="split-right"');
  const sheet = css('canvas/canvas');
  expect(sheet).toContain(':is(:hover,:focus-visible) .split-right { fill: var(--accent-focus)');
  expect(sheet).toContain(':is(:hover,:focus-visible) span { opacity: 1');
});

test('only an active paired pane gets four concentric 42px handles with outer settle', () => {
  const renderHandles = (isActive: boolean, paneCount: number) =>
    renderToStaticMarkup(createElement(ActivePanelIndicator, { isActive, paneCount, replacing: false }));
  expect(renderHandles(true, 1)).toBe('');
  expect(renderHandles(false, 2)).toBe('');
  expect(renderHandles(true, 2).match(/stroke-width="3" stroke-linecap="round"/g)).toHaveLength(4);
  expect(cornerGeometry(18, false)).toMatchObject({radius: 20, length: 42, offset: -42});
  expect(cornerGeometry(18, true)).toMatchObject({radius: 20, length: 126, offset: 0});
  const sheet = css('canvas/canvas');
  expect(sheet).toMatch(/\.panel-handles \{[^}]*color: var\(--accent-focus\);[^}]*opacity: 1/);
  expect(sheet).toContain('animation: outer-settle 180ms');
  expect(sheet).toContain('from { transform: translate(-6px, -6px)');
  expect(sheet).toContain('.panel-handles path { animation: none; transition: none; }');
});

test('hover gaps preserve a continuous cue for 500ms and explicit actions cancel it immediately', () => {
  vi.useFakeTimers();
  try {
    const change = vi.fn();
    const hover = previewHover(change);
    hover.enter('first');
    hover.leave('first');
    vi.advanceTimersByTime(499);
    hover.enter('next');
    hover.leave('first');
    vi.advanceTimersByTime(501);
    expect(change.mock.calls).toEqual([['first'], ['next']]);
    hover.leave('next');
    vi.advanceTimersByTime(500);
    expect(change).toHaveBeenLastCalledWith();
    hover.enter('again');
    hover.leave('again');
    hover.clear();
    expect(change).toHaveBeenLastCalledWith();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

test('keyboard focus reveals the absolute close control without changing the scroll area', () => {
  const close = css('canvas/CardClose');
  expect(close).toMatch(/\.card-close \{\s*position: absolute;/);
  expect(close).toMatch(/\.card-close:focus-visible \{\s*opacity: 1;/);
  const sheet = css('canvas/canvas') + close;
  expect(sheet).not.toMatch(/\.card-close:focus-visible[^{}]*\.card-scroll/);
  for (const [, rules] of sheet.matchAll(/\.card-close:focus-visible\s*\{([^}]*)\}/g))
    expect(rules).not.toMatch(/margin|padding|height|width|position|inset|top:|left:|right:/);
});
