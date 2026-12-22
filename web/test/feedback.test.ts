import { ActivePanelIndicator, cornerGeometry } from '../src/canvas/ActivePanelIndicator';
import { previewHover, replacementTarget } from '../src/canvas/PaneReplacementCue';
import { initialState, navigate } from '../src/canvas/navigation';
import { AlongsideButton } from '../src/canvas/Alongside';
import { expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

function css(file: string) {
  return readFileSync(new URL('../src/' + file + '.css', import.meta.url), 'utf8');
}
const palette = css('commands/palette');

test('palette panels nest rounded items concentrically', () => {
  const tokens = css('styles');
  expect(tokens).toContain('--radius-xl: 24px');
  expect(tokens).toContain('--radius-md: 12px');
  expect(palette).toMatch(/\.palette-body \{[^}]*--panel-inset: calc\(var\(--radius-xl\) - var\(--radius-md\)\);[^}]*border-radius: var\(--radius-xl\);[^}]*border: 0;/);
  expect(palette).toMatch(/\.palette-content \{[^}]*padding: var\(--panel-inset\);/);
  expect(palette).toMatch(/\[role=option\] \{[^}]*border-radius: var\(--radius-md\)/);
  expect(palette).not.toMatch(/\[role=listbox\] \{[^}]*margin/);
});

test('active slots and selections cannot claim the keyboard ring', () => {
  for (const sheet of [css('canvas/canvas'), palette]) {
    for (const [, selector, rules] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      if (/var\(--(?:focus-outline|accent-focus)\)/.test(rules) && selector.trim() !== '.panel-handles')
        expect(selector).toContain(':focus-visible');
  }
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
  expect(replacementTarget(left, 'c')).toBe('a');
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
