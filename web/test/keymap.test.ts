import { describe, expect, it, vi } from 'vitest';
import {
  availableBindings, defaultContext, resolveKey, verifyWorkspaceRecord, type KeyOptions,
} from '@activity-logger/core/workspace';
import { keyCommands } from '../src/commands/actions';
import { contextFor, keyOptions, recordTrace, resolveWorkspaceKey, type Trace } from '../src/keys/context';
import { defaults, keymap } from '../src/workspace/defaults';

const canvas = contextFor(null, false, false, 0, '', true, false);
const search = { ...contextFor('Search', true, false, 2, 'query', true, false), editorFocused: true };

describe('Canvas key dispatch', () => {
  it('lists and executes only actionable results', () => {
    const run = vi.fn();
    const commands = keyCommands({ switchMode: run, create: run, canCreate: true, card: false,
      close: run, move: run, count: 2, choose: run, alongside: false, help: run, edit: run,
      debug: run, status: run, dismiss: run, dismissible: true });
    const options: KeyOptions = { context: search, canRun: id => !!commands[id]?.canRun() };
    const listed = availableBindings(options).map(row => row.action);
    expect(listed).toContain('result.peek');
    expect(listed).not.toContain('result.alongside');
    expect(resolveKey({ key: 'Enter', altKey: true }, options)).toMatchObject({
      consumed: false, blocked: [{ action: 'result.alongside', reason: 'disabled' }],
    });
    const hit = resolveKey({ key: 'Enter', shiftKey: true }, options);
    commands[hit.action!]!.run();
    expect(run).toHaveBeenCalledWith('peek');
    expect(availableBindings({ ...options, context: canvas }).some(b => b.action.startsWith('result.'))).toBe(false);
  });

  it('drops continuations after timeout, context changes, and Escape', () => {
    const bindings = [{ action: 'keys.edit', id: 'edit', when: '!masked', keys: ['g', 'k'] }];
    const options = { context: canvas, bindings };
    const { prefix } = resolveKey({ key: 'g', timeStamp: 0 }, options);
    expect(availableBindings({ ...options, prefix })).toEqual(bindings);
    const key = { key: 'k', timeStamp: 899 };
    expect(resolveKey(key, { ...options, prefix }).action).toBe('keys.edit');
    expect(resolveKey({ ...key, timeStamp: 900 }, { ...options, prefix }).consumed).toBe(false);
    expect(resolveKey(key, { ...options, context: { ...canvas, online: false }, prefix }).consumed).toBe(false);
    expect(resolveKey({ key: 'Escape' }, { ...options, prefix }).action).toBe('layer.dismiss');
  });

  it('rejects collision and unknown context before activation', () => {
    const bindings = [...defaults.bindings, { id: 'duplicate', action: 'keys.debug', keys: ['Ctrl+K'], when: '' }];
    expect(verifyWorkspaceRecord(keymap, { ...defaults, bindings }).diagnostics).toContainEqual(
      expect.objectContaining({ relatedPath: 'bindings[0].keys', code: 'OVERLAP' }));
    bindings.at(-1)!.when = 'privateField';
    expect(verifyWorkspaceRecord(keymap, { ...defaults, bindings }).diagnostics[0].code).toBe('UNKNOWN_CONTEXT');
  });

  it('never traces editors, IME, clipboard data or masked events and retains only 100 events in order', () => {
    const event = { key: 'Enter', clipboardData: 'secret', target: { value: 'secret' } } as unknown as KeyboardEvent;
    const result = resolveKey(event, { context: defaultContext });
    expect(recordTrace([], event, search, result)).toEqual([]);
    expect(recordTrace([], event, { ...canvas, masked: true }, result)).toEqual([]);
    expect(recordTrace([], { ...event, isComposing: true }, canvas, result)).toEqual([]);
    let ring: Trace[] = [];
    for (let i = 0; i < 101; i++)
      ring = recordTrace(ring, { ...event, key: i === 1 ? 'ArrowUp' : 'Enter' }, canvas, result);
    expect(ring).toHaveLength(100);
    expect(ring[0].chord).toBe('ArrowUp');
    expect(ring.at(-1)).toMatchObject({ chord: 'Enter', blocked: [{ action: 'result.open', reason: 'guard' }] });
    expect(JSON.stringify(ring)).not.toContain('secret');
  });
});

it('retains only fixed privacy recovery and Escape when masked and scopes navigation to the palette input', () => {
  const command = { canRun: () => true, run() {} };
  const commands = { 'result.open': command, 'palette.actions': command, 'create.open': command };
  const masked = keyOptions({ ...canvas, masked: true }, null, { ...defaults, bindings: [] },
    commands, 'other', false, null, false);
  expect(resolveKey({ key: 'k', ctrlKey: true }, masked).action).toBe('palette.actions');
  expect(resolveKey({ key: 'n', altKey: true }, masked).consumed).toBe(false);
  const query = (input: boolean) => keyOptions(search, 'Search', defaults, commands, 'other', input, null, false);
  expect(resolveKey({ key: 'Enter' }, query(false)).consumed).toBe(false);
  expect(resolveKey({ key: 'Enter' }, query(true)).action).toBe('result.open');
  const modal = keyOptions(canvas, 'Quick Create', defaults, commands, 'other', false, null, false);
  expect(resolveKey({ key: 'k', ctrlKey: true }, modal).consumed).toBe(false);
  expect(resolveKey({ key: 'Escape' }, modal).action).toBe('layer.dismiss');
});

it('renders filtered help and the device-only editor without a Worker', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { WhichKey } = await import('../src/keys/WhichKey');
  const { KeymapEditor } = await import('../src/keys/KeymapEditor');
  const options = { context: search, canRun: (id: string) => id === 'result.peek' };
  const html = renderToStaticMarkup(createElement(WhichKey, { options, hide() {} }));
  expect(html).toContain('<kbd>Shift+Enter</kbd>');
  expect(html).not.toContain('Quick Create');
  const library = { online: false, workspace: { partition: 'test', status: 'empty', records: [], diagnostics: [] } };
  const editor = renderToStaticMarkup(createElement(KeymapEditor, {
    library: library as unknown as import('../src/library/LibraryGate').Library, close() {}, category: 'All', filter: '', resetFilters() {},
  }));
  expect(editor).toContain('Record Quick Create');
  expect(editor).toContain('Save on this device');
});

it.each(['Keyboard Shortcuts', 'Feature List / Changelog', 'Second note'] as const)(
  'routes both platform tab shortcuts from %s while isolating result keys', overlay => {
    const command = { canRun: () => true, run() {} };
    const commands = { 'palette.search': command, 'palette.actions': command, 'result.open': command };
    const context = { ...contextFor(overlay, true, false, 1, 'filter', true, false), editorFocused: true };
    for (const platform of ['mac', 'other'] as const) {
      const options = keyOptions(context, overlay, defaults, commands, platform, true, null, false);
      const mod = platform === 'mac' ? { metaKey: true } : { ctrlKey: true };
      expect(resolveWorkspaceKey({ ...mod, key: 'k' }, options, overlay).action).toBe('palette.actions');
      expect(resolveWorkspaceKey({ ...mod, key: '/' }, options, overlay).action).toBe('palette.search');
      expect(resolveWorkspaceKey({ key: 'Enter' }, options, overlay).action)
        .toBe(overlay === 'Second note' ? 'result.open' : null);
    }
  },
);

it('matches physical Option+N outside editors even when macOS emits a dead key', () => {
  for (const key of ['Dead', '˜', 'ñ', 'n']) {
    const event = {key, code: 'KeyN', altKey: true};
    for (const cardFocused of [false, true]) {
      const options: KeyOptions = {platform:'mac', context:{...canvas, cardFocused}};
      expect(resolveKey(event, options)).toMatchObject({consumed:true,action:'create.open'});
      const altGraph = {...event, getModifierState: () => true};
      expect(resolveKey(altGraph, options).action).toBe('create.open');
      expect(resolveKey(altGraph, {...options, platform:'other'}).consumed).toBe(false);
      expect(resolveKey({...event, isComposing:true}, options).consumed).toBe(false);
      expect(resolveKey(event, {...options,context:{...options.context,editorFocused:true}}).consumed).toBe(false);
    }
  }
});
