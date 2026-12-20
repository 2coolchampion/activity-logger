import { ActivePanelIndicator, cornerGeometry } from '../src/canvas/ActivePanelIndicator';
import { previewHover, replacementTarget } from '../src/canvas/PaneReplacementCue';
import { initialState, navigate } from '../src/canvas/navigation';
import { alongsidePicker, AlongsideButton } from '../src/canvas/Alongside';
import { expect, test, vi } from 'vitest';
import { KeyDebugger } from '../src/keys/KeyDebugger';
import { WhichKey } from '../src/keys/WhichKey';
import { formatShortcut } from '../src/keys/shortcut';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolveKey } from '@activity-logger/core/workspace';
import { actionRegistry, isPalettePage, splitAction, suspendCanvasMatches } from '../src/commands/actions';
import { QuickCreate } from '../src/library/QuickCreate';
import { CommandPalette, Modal } from '../src/commands/CommandPalette';
import { directory } from '../src/learn/seeds';
import { snapshot } from '../src/workspace/runtime';
import { defaults } from '../src/workspace/defaults';
import { contextFor, keyOptions } from '../src/keys/context';
import { selectionScroll, stageViewport } from '../src/canvas/viewport';
import { summaries } from '../src/goals/goalNavigation';
import { projectLibrary } from '../src/library/projection';
import type { Library } from '../src/library/LibraryGate';
import { readFileSync } from 'node:fs';

function css(file: string) {
  return readFileSync(new URL('../src/' + file + '.css', import.meta.url), 'utf8');
}
const palette = css('commands/palette');

test('shortcut labels preserve stroke boundaries and platform-specific modifiers', () => {
  expect(formatShortcut('Mod+Shift+A Alt+Enter', true)).toBe('⇧⌘A ⌥↵');
  expect(formatShortcut('Ctrl+Meta+ArrowLeft', true)).toBe('⌃⌘←');
  expect(formatShortcut('Mod+/ Escape', false)).toBe('Ctrl+/ Esc');
  expect(formatShortcut('Mod+K Shift+Enter', false)).toBe('Ctrl+K Shift+Enter');
});

type PaletteProps = ComponentProps<typeof CommandPalette>;
function render(mode: PaletteProps['mode'], query = '', suspended = false, hints?: PaletteProps['hints']) {
  const { cards } = projectLibrary([{ kind: 'text', entity_id: 'a', revision: 1,
    source_ids: [], status: 'ready', text: 'Journal' }]);
  const registry = actionRegistry();
  registry.registerAction(splitAction(() => {}, true));
  return renderToStaticMarkup(createElement(CommandPalette, {
    mode, draft: query, query, suspended, registry, help: mode === 'Search' ? () => {} : undefined, hints,
    learn: { directory: directory(undefined), keysFor: () => [], launch() {}, liveReady: false },
    library: { workspace: { partition: 'one', status: 'empty', records: [], diagnostics: [] } } as unknown as Library,
    results: query ? [] : [...summaries(cards).values()],
    picker: mode === 'Second note' ? 'Open a note side-by-side' : undefined,
    alongside: () => true, select() {}, choose() {}, close() {}, dismiss() {}, change() {}, switchMode() {}, setDraft() {}, keysFor: () => [],
  }));
}

test('the same fixed top, tabs, input and scrolling body serve empty and populated palette modes', () => {
  for (const html of [render('Actions', 'f'), render('Actions', 'fa'), render('Search'), render('Search', 'missing'),
    render('Keyboard Shortcuts'), render('Feature List / Changelog'), render('Second note')]) {
    expect(html.match(/<dialog/g)).toHaveLength(1);
    const top = html.split('palette-head')[0];
    expect(top).toMatch(/Command palette.*palette-search.*<svg.*palette-input.*card-close.*palette-effects.*<canvas.*search-glint.*search-caret/s);
    expect(top.match(/class="palette-input"/g)).toHaveLength(1);
    expect(top).not.toContain('<kbd>');
    expect(html).toContain('palette-body');
  }
  expect(palette).toMatch(/Command palette.*\[open\][^}]*inset-block: 12dvh auto;[^}]*margin-block: 0;/);
  expect(palette).toMatch(/\.palette-body [^}]*overflow-y: auto;[^}]*transition: height/);
  expect(render('Keyboard Shortcuts')).toMatch(/Filter shortcuts.*Workspace.*Help.*Record Quick Create/s);
  expect(render('Feature List / Changelog')).toMatch(/Find a lesson.*By component.*By user flow.*Watch/s);
});

test('Keybinding Help docks after the results inside the rounded palette card', () => {
  const context = contextFor('Search', true, false, 1, '', true, false);
  const options = keyOptions(context, 'Search', defaults, {}, 'other', true, null, true);
  const help = createElement(WhichKey, { options, hide() {} });
  const html = render('Search', '', false, help);
  expect(html).toMatch(/class="palette-body">.*class="palette-content".*<aside class="which-key .*<\/aside><\/div><\/dialog>$/s);
  expect(html).toMatch(/palette-help"[^>]*aria-pressed="true"/);
  expect(render('Search')).toMatch(/palette-help"[^>]*aria-pressed="false"/);
  const keys = css('keys/keys');
  expect(keys).toMatch(/\.palette-body \.which-key \{[^}]*border-top: 1px solid var\(--border-hairline\)/);
  expect(keys).toMatch(/\.which-key, \.key-debugger \{[^}]*padding: 20px;/);
  expect(keys).toMatch(/\.palette-body \.which-key \{[^}]*max-height: 30dvh;/);
  expect(renderToStaticMarkup(help)).toContain('class="which-key squircle-xl"');
  const debuggerPanel = createElement(KeyDebugger, { context, events: [], close() {} });
  expect(renderToStaticMarkup(debuggerPanel)).toContain('class="key-debugger squircle-xl"');
  expect(css('styles')).toContain('.squircle-xl { border-radius: var(--radius-xl); }');
});

test('only empty Search shows No matches, inside the visible results panel', () => {
  const [header, body] = render('Search', 'missing').split('class="palette-body"');
  expect(header).not.toContain('No matches');
  expect(body).toMatch(/^><div class="palette-content">.*role="status">No matches</s);
  expect(render('Search')).not.toContain('No matches');
  for (const mode of ['Actions', 'Feature List / Changelog', 'Keyboard Shortcuts', 'Second note'] as const) {
    expect(render(mode, 'missing')).not.toContain('No matches');
  }
  expect(render('Actions', 'missing')).toContain('No actions found');
  expect(readFileSync(new URL('../src/canvas/CanvasWorkspace.tsx', import.meta.url), 'utf8')).not.toContain('No matches');
});

test('palette panels nest rounded items concentrically and inset introductory text equally', () => {
  const tokens = css('styles');
  expect(tokens).toContain('--radius-xl: 24px');
  expect(tokens).toContain('--radius-md: 12px');
  expect(palette).toMatch(/\.palette-body \{[^}]*--panel-inset: calc\(var\(--radius-xl\) - var\(--radius-md\)\);[^}]*border-radius: var\(--radius-xl\);[^}]*border: 0;/);
  expect(palette).toMatch(/\.palette-content \{[^}]*padding: var\(--panel-inset\);/);
  expect(palette).toMatch(/\[role=option\] \{[^}]*border-radius: var\(--radius-md\)/);
  expect(palette).not.toMatch(/\[role=listbox\] \{[^}]*margin/);
  expect(palette).toContain('--text-inset: 20px');
  expect(palette).toMatch(/\.palette-content:has\(> \.lesson-list[^}]*padding: var\(--text-inset\)/);
  expect(palette).toContain('.lesson-list > p:first-child { margin: 0; }');
  expect(css('keys/keys')).toMatch(/\.key-editor > small:first-child \{[^}]*calc\(var\(--text-inset\) - var\(--panel-inset\)\);[^}]*padding: var\(--extra\) var\(--extra\) 0;/);
});

test('each tab group has one floating surface and one sliding selection', () => {
  for (const mode of ['Search', 'Actions', 'Feature List / Changelog', 'Keyboard Shortcuts'] as const) {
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

test('shortcut actions float over the list with an accessible reset and device save', () => {
  const html = render('Keyboard Shortcuts');
  expect(html).toMatch(/class="key-actions" role="group" aria-label="Shortcut changes">\s*<button[^>]*>Reset all<\/button><button[^>]*>Save on this device<\/button>/);
  const styles = css('keys/keys');
  expect(styles).toMatch(/\.key-actions \{[^}]*position: sticky;[^}]*bottom: var\(--panel-inset\);[^}]*pointer-events: none/);
  expect(styles).toMatch(/\.key-actions button \{[^}]*pointer-events: auto[^}]*border-radius: var\(--radius-md\)/);
  expect(styles).not.toMatch(/\.key-actions \{[^}]*background: (?!transparent)/);
});

test('a demo suspends Features in place and restores the exact launch button and list offset', () => {
  const html = render('Feature List / Changelog', '', true);
  expect(html).toMatch(/data-suspended="true".*lesson-list.*Practice/s);
  class Button { isConnected = true; focus = vi.fn(); }
  const button = new Button();
  const list = { isConnected: true, scrollTop: 629, scrollLeft: 0, scrollTo: vi.fn() };
  const root = { isConnected: true, querySelectorAll: (selector: string) => selector.split(',').includes('.palette-body') ? [list] : [] };
  vi.stubGlobal('HTMLElement', Button);
  vi.stubGlobal('HTMLInputElement', class {});
  vi.stubGlobal('HTMLTextAreaElement', class {});
  vi.stubGlobal('document', { activeElement: button, getSelection: () => null });
  try {
    const restore = snapshot(root as unknown as HTMLElement);
    list.scrollTop = 0;
    restore();
    expect(list.scrollTo).toHaveBeenCalledWith(0, 629);
    expect(button.focus).toHaveBeenCalledWith({ preventScroll: true });
  } finally { vi.unstubAllGlobals(); }
});

test('child pages offer Back and isolate filters from result commands', () => {
  for (const mode of ['Keyboard Shortcuts', 'Feature List / Changelog', 'Second note', 'Actions'] as const) {
    expect(render(mode)).toContain(isPalettePage(mode) ? 'Back to Actions' : 'Close palette');
    const context = contextFor(mode, true, false, 1, '', true, false);
    const command = { run() {}, canRun: () => true };
    const options = keyOptions({ ...context, editorFocused: true }, mode, defaults,
      { 'result.open': command }, 'other', true, null, false);
    expect(resolveKey({ key: 'Enter' }, options).action).toBe(context.paletteOpen ? 'result.open' : null);
    expect(resolveKey({ key: 'Escape' }, options).action).toBe('layer.dismiss');
  }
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

test('active slots, selections, recording and lesson annotations cannot claim the keyboard ring', () => {
  for (const sheet of [css('canvas/canvas'), palette, css('keys/keys'), css('learn/learn'), css('goals/workflow')]) {
    for (const [, selector, rules] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      if (/var\(--(?:focus-outline|accent-focus)\)/.test(rules) && selector.trim() !== '.panel-handles')
        expect(selector).toContain(':focus-visible');
  }
});

test('nearby and picker actions admit only a different authorized source in a single spatial pane', () => {
  const { cards } = projectLibrary(['a', 'b', 'c'].map(entity_id => ({
    kind: 'text', entity_id, revision: 1, source_ids: [], status: 'ready', text: 'Note ' + entity_id,
  })));
  const rows = summaries(cards);
  rows.set('c', { entityId: 'c', title: 'Something else', kind: 'condition' });
  const split = alongsidePicker(['a'], rows, true);
  expect(split.available).toBe(true);
  expect(split.results(cards, '').map(row => row.entityId)).toEqual(['b']);
  expect(split.results(cards, 'nothing')).toEqual([]);
  expect(split.accepts('a')).toBe(false);
  expect(split.accepts('b')).toBe(true);
  expect(split.accepts('c')).toBe(false);
  expect(split.accepts('withdrawn')).toBe(false);
  expect(alongsidePicker(['a', 'b'], rows, true).available).toBe(false);
  expect(alongsidePicker([], rows, true).available).toBe(false);
  expect(alongsidePicker(['a'], rows, false).available).toBe(false);
});

test('canvas recommendations stay paused across lesson launch, Practice and Features restoration', () => {
  const features = 'Feature List / Changelog';
  expect(suspendCanvasMatches(null, '', false)).toBe(false);
  for (const training of [true, false]) expect(suspendCanvasMatches(features, '', training)).toBe(true);
  expect(suspendCanvasMatches('Keyboard Shortcuts', '', false)).toBe(true);
  expect(suspendCanvasMatches('Search', 'forest', false)).toBe(false);
  expect(suspendCanvasMatches('Second note', 'forest', false)).toBe(false);
  expect(suspendCanvasMatches(features, 'forest', false)).toBe(false);
  expect(suspendCanvasMatches(features, 'forest', true)).toBe(true);
});

test('palette delegates root close and child back to the hidden magnetic panel button', () => {
  for (const mode of ['Search', 'Actions', 'Feature List / Changelog', 'Keyboard Shortcuts', 'Second note'] as const) {
    const html = render(mode);
    const label = isPalettePage(mode) ? 'Back to Actions' : 'Close palette';
    expect(html).toContain('data-panel="true" class="card-close" aria-label="' + label + '"');
    expect(html).not.toContain('<kbd>Esc</kbd>');
  }
  expect(css('canvas/CardClose')).toMatch(/\.card-close\s*\{[^}]*opacity: 0;[^}]*pointer-events: none/);
});

test('palette children request wider layouts with a fixed gap above the anchored input', () => {
  expect(palette).toContain('min(var(--palette-width, 580px), calc(100vw - 32px))');
  expect(palette).toContain('transition: width 220ms');
  expect(palette).toMatch(/Command palette.*\[open\][^}]*gap: 10px;[^}]*background: transparent/);
  expect(palette).toMatch(/body:has.*palette-trigger[^}]*opacity: 0/);
  expect(render('Search').split('palette-head')[0]).not.toContain('<kbd>');
  expect(palette).toMatch(/shortcuts.*--palette-width: 840px/);
  expect(palette).toMatch(/features.*--palette-width: 720px/);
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

test('Quick Create keeps its accessible name without a title or native select', () => {
  const form = createElement(QuickCreate, { library: { actions: ['import_text'], items: [], online: true } as unknown as Library, done() {} });
  const html = renderToStaticMarkup(createElement(Modal, {name:'Quick Create', close() {}, children:form}));
  expect(html).toContain('aria-label="Quick Create"');
  expect(html).not.toMatch(/<h2|<select/);
  expect(html).toContain('aria-label="Source text"');
  expect(html).toContain('role="combobox"');
  expect(html).toContain('role="listbox"');
  expect(html).toContain('>Conversation</div>');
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
