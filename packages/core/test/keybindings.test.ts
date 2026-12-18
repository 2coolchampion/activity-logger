import { expect, test } from 'vitest';
import {
  actionCatalog,
  contextKeys,
  type BooleanKey,
  availableBindings,
  compileWhenBitset,
  defaultContext,
  evaluateWhen,
  expandChord,
  isReservedChord,
  normalizeChord,
  parseSequence,
  parseWhen,
  resolveKey,
  type KeyOptions,
} from '../src/workspace/index.ts';

test('when has typed, short-circuit boolean precedence and exact feasible intersections', () => {
  const ast = parseWhen("!online && canvas || paletteMode != 'closed'");
  expect(evaluateWhen(ast, { ...defaultContext, online: true })).toBe(false);
  expect(
    evaluateWhen(ast, { ...defaultContext, online: true, paletteOpen: true, paletteMode: 'actions' }),
  ).toBe(true);
  expect(evaluateWhen(parseWhen(''), defaultContext)).toBe(true);
  expect(compileWhenBitset("paletteMode == 'closed'") & compileWhenBitset('paletteOpen')).toBe(0n);
  expect(compileWhenBitset("!paletteOpen && paletteMode != 'closed'")).toBe(0n);
  expect(compileWhenBitset('goalGraphOpen && canvas')).toBe(0n);
  expect(compileWhenBitset('!(canvas || online)')).toBe(compileWhenBitset('!canvas && !online'));
  expect(compileWhenBitset('peekOpen && goalGraphOpen')).not.toBe(0n);
});

test('when rejects incomplete, untyped, and over-budget expressions', () => {
  for (const invalid of [
    '0',
    'ghost',
    'constructor',
    'canvas online',
    'canvas ||',
    'canvas;',
    '(canvas',
    'paletteMode',
    "online == 'true'",
    "paletteMode != 'other'",
    'paletteMode == "closed"',
    'canvas'.padEnd(257),
    '!'.repeat(9) + 'canvas',
    '('.repeat(9) + 'canvas' + ')'.repeat(9),
    Array(33).fill('online').join('||'),
  ])
    expect(() => parseWhen(invalid)).toThrow();
  expect(() => parseWhen('!'.repeat(8) + 'canvas')).not.toThrow();
  expect(() => parseWhen('!' + Array(32).fill('online').join('||'))).not.toThrow();
});

test('canonical strokes expand exactly on both platforms', () => {
  expect(normalizeChord('shift+alt+ctrl+k')).toBe('Ctrl+Alt+Shift+K');
  expect(normalizeChord('Shift+/')).toBe('?');
  expect(normalizeChord('Shift+?')).toBe('?');
  expect(expandChord('Mod+K', 'mac')).toBe('Meta+K');
  expect(expandChord('Mod+K', 'other')).toBe('Ctrl+K');
  expect(parseSequence(['G', 'k'])).toEqual(['g', 'k']);
  for (const keys of [
    [],
    ['g', 'k', 'j'],
    ['Ctrl+'],
    ['Alt+Shift'],
    ['Mod+Ctrl+K'],
    ['bad'],
    ['Ctrl+Ctrl+K'],
    ['g k'],
  ]) {
    expect(() => parseSequence(keys)).toThrow();
  }
  for (const keys of [
    'Mod+N',
    'Ctrl+T',
    'Meta+W',
    'Mod+Shift+T',
    'Alt+F4',
    'F5',
    'Escape',
    'Shift+Escape',
    'Ctrl+L',
  ]) {
    expect(isReservedChord(keys)).toBe(true);
  }
  expect(isReservedChord('Mod+K')).toBe(false);
});

const base: KeyOptions = { context: defaultContext };
const search: KeyOptions = {
  context: {
    ...defaultContext,
    paletteOpen: true,
    paletteMode: 'search',
    hasResults: true,
    editorFocused: true,
  },
};
test('single strokes match exactly, expose blocked reasons and have fixed guard priority', () => {
  expect(resolveKey({ key: 'k', metaKey: true }, { ...base, platform: 'mac' }).action).toBe(
    'palette.actions',
  );
  expect(resolveKey({ key: 'k', metaKey: true }, base).consumed).toBe(false);
  expect(resolveKey({ key: 'k', ctrlKey: true, shiftKey: true }, base).consumed).toBe(false);
  expect(resolveKey({ key: '?', shiftKey: true }, base).action).toBe('keys.help');
  expect(resolveKey({ key: 'Enter', shiftKey: true }, search).action).toBe('result.peek');
  expect(resolveKey({ key: 'Enter', shiftKey: true }, base).blocked).toContainEqual({
    action: 'result.peek',
    reason: 'guard',
  });
  expect(resolveKey({ key: 'Enter' }, { ...search, canRun: () => false }).blocked).toContainEqual({
    action: 'result.open',
    reason: 'disabled',
  });
  expect(resolveKey({ key: 'Escape' }, { ...base, bindings: [], canRun: () => false }).action).toBe(
    'layer.dismiss',
  );
  expect(resolveKey({ key: 'Escape' }, { ...base, recorderActive: true }).consumed).toBe(false);
  expect(resolveKey({ key: 'Enter' }, { ...search, trainingAction: 'result.peek' }).consumed).toBe(false);
  expect(resolveKey({ key: 'Escape' }, { ...search, trainingAction: 'result.peek' }).action).toBe(
    'layer.dismiss',
  );
  expect(resolveKey({ key: '?', shiftKey: true }, { ...base, overlayActions: [] }).consumed).toBe(false);
});

test('event filtering ignores composition, repeats, consumed keys and text input', () => {
  for (const event of [
    { key: 'Dead' },
    { key: '?', isComposing: true },
    { key: '?', repeat: true },
    { key: '?', defaultPrevented: true },
    { key: '?', getModifierState: () => true },
  ])
    expect(resolveKey(event, base).consumed).toBe(false);
  expect(resolveKey({ key: 'ArrowUp', repeat: true }, search).action).toBe('result.prev');
  expect(resolveKey({ key: 'Enter', repeat: true }, search).consumed).toBe(false);
  expect(
    resolveKey(
      { key: 'g' },
      { context: search.context, bindings: [{ id: 'go', action: 'result.peek', keys: ['g'], when: '' }] },
    ).consumed,
  ).toBe(false);
});

test('which-key shares the capability, prefix and context filters, with no ambiguous execution', () => {
  const opts: KeyOptions = {
    ...base,
    bindings: [
      { id: 'go', action: 'keys.help', keys: ['g', 'k'], when: 'canvas' },
      { id: 'go.open', action: 'create.open', keys: ['g', 'o'], when: '!online' },
      { id: 'other', action: 'palette.search', keys: ['p'], when: '' },
    ],
  };
  const { prefix, consumed } = resolveKey({ key: 'g', timeStamp: 0 }, opts);
  expect(consumed).toBe(true);
  expect(prefix).toBeTruthy();
  const next = { ...opts, prefix };
  expect(availableBindings(next).map((b) => b.action)).toEqual(['keys.help']);
  expect(resolveKey({ key: 'k', timeStamp: 899 }, next).action).toBe('keys.help');
  expect(resolveKey({ key: 'k', timeStamp: 900 }, next).consumed).toBe(false);
  expect(resolveKey({ key: 'k' }, { ...next, context: { ...defaultContext, online: false } }).consumed).toBe(
    false,
  );
  expect(resolveKey({ key: 'Escape' }, next).action).toBe('layer.dismiss');
  expect(
    availableBindings({ ...search, canRun: (id) => id !== 'result.open' }).map((b) => b.action),
  ).not.toContain('result.open');
  expect(availableBindings(base).map((b) => b.action)).not.toContain('result.peek');
  const ambiguous = {
    ...opts,
    bindings: [...opts.bindings!, { id: 'conflict', action: 'keys.edit', keys: ['g'], when: '' }],
  };
  expect(resolveKey({ key: 'g' }, ambiguous).consumed).toBe(false);
});

test('editor protection, layer priority and which-key account for focus and no-op dismissal', () => {
  const editor = {
    context: { ...defaultContext, editorFocused: true },
    bindings: [{ id: 'open', action: 'palette.search', keys: ['Enter'], when: '' }],
  };
  expect(resolveKey({ key: 'Enter' }, editor).consumed).toBe(false);
  expect(availableBindings({ ...base, canRun: () => false })).toEqual([]);
  const focused = { ...defaultContext, cardFocused: true };
  const close = { id: 'close', action: 'card.close', keys: ['x'], when: '' };
  expect(resolveKey({ key: 'x' }, { context: focused, bindings: [close] }).action).toBe('card.close');
  expect(
    resolveKey({ key: 'x' }, { context: { ...focused, peekOpen: true }, bindings: [close] }).consumed,
  ).toBe(false);
  expect(
    resolveKey(
      { key: 'x' },
      { context: { ...focused, canvas: false, goalGraphOpen: true }, bindings: [close] },
    ).consumed,
  ).toBe(false);
});

test('normalization round trips for all defaults, capabilities and platforms', () => {
  for (const options of [base, search]) {
    for (const platform of ['mac', 'other'] as const) {
      for (const binding of availableBindings({ ...options, platform })) {
        const stroke = expandChord(binding.keys[0]!, platform);
        const parts = stroke.split('+');
        const key = parts.pop()!;
        const result = resolveKey(
          {
            key,
            shiftKey: key === '?' || parts.includes('Shift'),
            altKey: parts.includes('Alt'),
            ctrlKey: parts.includes('Ctrl'),
            metaKey: parts.includes('Meta'),
          },
          { ...options, platform },
        );
        expect(result.action).toBe(binding.action);
      }
    }
  }
});

test('catalog guards agree with direct evaluation on every feasible truth-table row', () => {
  const rows = [];
  for (let i = 0; i < 2 ** contextKeys.boolean.length; i++) {
    const flags = Object.fromEntries(
      contextKeys.boolean.map((key, j) => [key, Boolean(i & (1 << j))]),
    ) as Record<BooleanKey, boolean>;
    if (flags.canvas && flags.goalGraphOpen) continue;
    for (const paletteMode of contextKeys.paletteMode) {
      if (flags.paletteOpen === (paletteMode === 'closed')) continue;
      rows.push({ ...flags, paletteMode });
    }
  }
  expect(rows).toHaveLength(4608);
  for (const expression of new Set(actionCatalog.map((a) => a.guard))) {
    const ast = parseWhen(expression);
    const expected = rows.reduceRight((mask, row) => (mask << 1n) | BigInt(evaluateWhen(ast, row)), 0n);
    expect(compileWhenBitset(ast), expression).toBe(expected);
  }
});
