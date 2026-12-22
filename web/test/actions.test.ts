import { expect, it, vi } from 'vitest';
import { actionRegistry } from '../src/commands/actions';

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
