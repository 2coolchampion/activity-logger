import { expect, it, vi } from 'vitest';
import { actionRegistry, debugSnapshot, registerAction } from '../src/commands/actions';

it('filters aliases locally and rechecks eligibility and disposal at dispatch', () => {
  const registry = actionRegistry();
  const run = vi.fn();
  let allowed = true;
  const dispose = registry.registerAction({ id: 'check', label: 'Check', group: 'Diagnostics',
    aliases: ['inspect'], defaultKeys: [], when: () => true, canRun: () => allowed, run });
  expect(registry.match('INSPECT')).toHaveLength(1);
  registry.dispatch('check');
  allowed = false;
  registry.dispatch('check');
  dispose();
  allowed = true;
  registry.dispatch('check');
  expect(run).toHaveBeenCalledOnce();
});

it('only copies diagnostic aggregates', () => {
  const data = { query: 'private', activeId: 'private', mode: 'focus' as const, focusIds: ['private'] };
  expect(JSON.parse(debugSnapshot(data, 4, false, true, 2, 0.5))).toEqual({
    mode: 'focus', centers: 1, candidates: 4, masked: false, online: true, layoutMs: 2, topScore: 0.5,
  });
});

it('disposing a contextual diagnostic invalidates an already open palette', () => {
  const run = vi.fn();
  const dispose = registerAction({ id: 'cache', label: 'Cache health', group: 'Diagnostics',
    defaultKeys: [], when: () => true, canRun: () => true, run });
  const registry = actionRegistry();
  const [entry] = registry.match('cache');
  dispose();
  expect(registry.dispatch(entry.id)).toBe(false);
  expect(actionRegistry().match('cache')).toEqual([]);
  expect(run).not.toHaveBeenCalled();
});
