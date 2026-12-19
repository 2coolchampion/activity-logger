import { expect, it, vi } from 'vitest';
import {
  actionCatalog,
  availableBindings,
  defaultKeymapConfig,
  defaultVerifierSpecs,
  resolveKey,
  verifyWorkspaceRecord,
} from '@activity-logger/core/workspace';
import { createEngine } from '../src/learn/engine';
import { liveRun } from '../src/learn/Onboarding';
import { keyContext, practice, supported } from '../src/learn/sandbox';
import { docs, lessons } from '../src/learn/seeds';
import { tutor } from '../src/learn/speech';
import { rehearsal, snapshot } from '../src/workspace/runtime';

it('verifies every shipped document and lesson with Option A+ and covers every action', () => {
  for (const [kind, rows] of [
    ['#component-doc', docs],
    ['#feature-lesson', lessons],
  ] as const) {
    for (const row of rows)
      expect(verifyWorkspaceRecord(kind, row, defaultVerifierSpecs[kind]).diagnostics, row.title).toEqual([]);
    expect(new Set(rows.map((r) => ('slug' in r ? r.slug : r.componentId))).size).toBe(rows.length);
  }
  const actions = new Set([
    ...docs.flatMap((d) => d.actions),
    ...lessons.flatMap((l) => l.steps.map((s) => s.action)),
  ]);
  expect(actionCatalog.filter((a) => !actions.has(a.id))).toEqual([]);
});

const lesson = (slug: string) => lessons.find((l) => l.slug === slug)!;
it('verifies Open two notes side-by-side against the Option A+ feature lesson spec', () => {
  const row = lesson('open-two-notes-side-by-side');
  expect(row).toMatchObject({
    title: 'Open two notes side-by-side',
    components: ['search.result', 'canvas.card'],
    fixture: 'search',
  });
  expect(verifyWorkspaceRecord('#feature-lesson', row, defaultVerifierSpecs['#feature-lesson']).diagnostics)
    .toEqual([]);
});

it.each(['passive', 'active'] as const)('keeps both notes open during %s playback', (mode) => {
  const row = lesson('open-two-notes-side-by-side');
  const adapter = practice(row);
  const timers: (() => void)[] = [];
  const run = createEngine(row, mode, adapter, (fn) => {
    timers.push(fn);
    return () => {};
  });
  run.start();
  const first = adapter.read().canvas.activeId;
  for (const action of ['result.alongside', 'card.activate']) {
    if (mode === 'passive') timers.shift()!();
    else run.input(run.read(), action);
    const { focusIds, activeId } = adapter.read().canvas;
    expect(focusIds).toHaveLength(2);
    expect(focusIds[0]).toBe(first);
    expect(activeId).toBe(action === 'card.activate' ? first : focusIds[1]);
    timers.shift()!();
  }
  expect(run.read().phase).toBe('complete');
});

it('requires each observed transition, fences stale steps and restarts only practice for retrieval', () => {
  const row = lesson('mouseless');
  const adapter = practice(row);
  const start = adapter.read();
  const run = createEngine(row, 'active', adapter);
  run.start();
  const first = run.read();
  run.input(first, 'result.open');
  expect(run.read()).toBe(first);
  for (const s of row.steps) run.input(run.read(), s.action);
  expect(run.read().retrieval).toBe(true);
  expect(adapter.read()).toEqual(start);
  run.input(first, 'result.peek');
  expect(adapter.read()).toEqual(start);
  for (const s of row.steps) run.input(run.read(), s.action);
  expect(run.read().phase).toBe('complete');
  run.dispose();
  run.dispose();
});
it('pauses Watch, ignores cancelled callbacks, and requires the correct postcondition', () => {
  const row = lesson('related');
  const timers: (() => void)[] = [];
  const adapter = practice(row);
  const run = createEngine(row, 'passive', adapter, (fn) => {
    timers.push(fn);
    return () => {};
  });
  run.start();
  run.pause();
  timers.shift()!();
  expect(adapter.read().canvas.query).toBe('');
  run.resume();
  timers.shift()!();
  expect(adapter.read().canvas.query).toBe('#voice boat');
  timers.shift()!();
  expect(run.read().phase).toBe('complete');
  const broken = createEngine(row, 'active', { ...adapter, execute: () => undefined });
  broken.start();
  broken.input(broken.read(), 'query.fill');
  expect(broken.read().phase).toBe('cancelled');
});
it('never reads edited text aloud, tolerates missing voices and cancels playback', () => {
  const voice = { getVoices: vi.fn(() => [] as string[]), speak: vi.fn(), cancel: vi.fn() };
  const speak = tutor(voice);
  const row = lesson('related');
  expect(speak.play(row, 0)).toBe(false);
  voice.getVoices.mockReturnValue(['local']);
  expect(speak.play({ ...row, steps: [{ ...row.steps[0], prompt: 'private' }] }, 0)).toBe(false);
  expect(speak.play(row, 0)).toBe(true);
  speak.stop();
  speak.stop();
  expect(voice.cancel).toHaveBeenCalledTimes(1);
  expect(voice.speak).toHaveBeenCalledWith(row.steps[0].prompt, expect.any(Function));
});

it('runs every shipped rehearsal to a verified result and refuses a live fixture', () => {
  for (const row of lessons.filter((l) => l.kind === 'demo')) expect(supported(row), row.slug).toBe(true);
  expect(() => rehearsal(lesson('owner-onboarding'), defaultKeymapConfig)).toThrow();
});
it('practices the actual remapped chord, ignores wrong input and repeats without a synthetic success', () => {
  const row = lesson('mouseless');
  const runtime = rehearsal(row, defaultKeymapConfig);
  runtime.config.bindings.find((b) => b.action === 'result.peek')!.keys = ['Ctrl+Enter'];
  const adapter = practice(row);
  const run = createEngine(row, 'active', adapter);
  run.start();
  for (const retrieval of [false, true]) {
    const options = () => ({ context: keyContext(adapter.read()), bindings: runtime.config.bindings });
    expect(run.read().retrieval).toBe(retrieval);
    expect(availableBindings(options()).find((b) => b.action === 'result.peek')?.keys).toEqual([
      'Ctrl+Enter',
    ]);
    expect(resolveKey({ key: 'Enter', shiftKey: true }, options()).action).toBeNull();
    for (const event of [{ key: 'Enter', ctrlKey: true }, { key: 'Escape' }, { key: 'Escape' }]) {
      const key = resolveKey(event, options());
      expect(key.consumed).toBe(true);
      run.input(run.read(), key.action!);
    }
  }
  expect(run.read().phase).toBe('complete');
});
it('live walkthrough waits for authorized objects, refuses remote definitions and preserves confirmed work on exit', () => {
  const row = lesson('new-user-onboarding');
  expect(() => liveRun({ ...row }, { index: 0 })).toThrow();
  const live = liveRun(row, { index: 0 });
  live.created('note');
  const rows = new Map();
  const view = { online: true, flow: { rows }, canvas: { activeId: 'note' } } as Parameters<
    typeof live.observe
  >[0];
  live.observe(view);
  expect(live.step().action).toBe('note.save');
  rows.set('note', { kind: 'source', card: { traits: ['text'] } });
  live.observe(view);
  expect(live.step().action).toBe('goal.save');
  live.run.dispose();
  live.confirm('goal.save', 'goal.saved');
  expect(live.run.read().index).toBe(1);
  expect(rows.get('note').kind).toEqual('source');
});
it('rewinds exactly once on injected failure, without replaying the action or saving a draft', () => {
  const row = lesson('create');
  const adapter = practice(row);
  const run = createEngine(row, 'active', {
    ...adapter,
    execute: () => {
      throw Error('fixture failure');
    },
  });
  const phases: string[] = [];
  run.subscribe(() => phases.push(run.read().phase));
  run.start();
  run.input(run.read(), 'create.fill');
  run.cancel();
  expect(phases.slice(-2)).toEqual(['rewind', 'cancelled']);
  expect(phases.filter((p) => p === 'rewind')).toHaveLength(1);
});

it('restores focus, caret and both scroll axes without rehydrating detached content', () => {
  class Field {
    selectionStart = 3;
    selectionEnd = 6;
    isConnected = true;
    focus = vi.fn();
    setSelectionRange = vi.fn();
  }
  const input = new Field();
  const stage = { scrollLeft: 15, scrollTop: 130, isConnected: true, scrollTo: vi.fn() };
  const root = { isConnected: true, querySelectorAll: () => [stage] } as unknown as HTMLElement;
  vi.stubGlobal('document', { activeElement: input, getSelection: () => null });
  vi.stubGlobal('HTMLElement', Field);
  vi.stubGlobal('HTMLInputElement', Field);
  try {
    const restore = snapshot(root);
    input.selectionStart = 0;
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
    restore();
    expect(input.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(input.setSelectionRange).toHaveBeenCalledWith(3, 6);
    expect(stage.scrollTo).toHaveBeenCalledWith(15, 130);
    input.isConnected = stage.isConnected = false;
    restore();
    expect(input.focus).toHaveBeenCalledTimes(1);
    expect(stage.scrollTo).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
