import { test, expect } from 'vitest';
import fc from 'fast-check';
import {
  deletionStep,
  inspectDeletion,
  type DeletionState,
  type DeletionCommand,
} from '@activity-logger/core/containers';
import {
  resolveCanonical,
  serializeContainerClipboard,
  deserializeContainerClipboard,
} from '@activity-logger/core/containers';

test('active paths distinguish shared children from recursion', () => {
  const links = new Map([
    ['a', ['b', 'b']],
    ['b', ['x']],
    ['x', []],
  ]);
  expect(resolveCanonical('a', links)).toEqual({ ok: true, entityId: 'x' });
  links.set('x', ['a']);
  expect(resolveCanonical('a', links)).toEqual({
    ok: false,
    code: 'recursive_container_cycle',
    cyclePath: ['a', 'b', 'x', 'a'],
  });
  links.set('a', ['a']);
  expect(resolveCanonical('a', links)).toMatchObject({ ok: false, cyclePath: ['a', 'a'] });
});
test('clipboard discriminates plain and live, enforcing streamer mode both ways', () => {
  const copy = {
    kind: 'plain' as const,
    plainText: 'private',
    isSecret: false,
    markers: [{ startUtf16: 0, endUtf16: 7, isSecret: true }],
  };
  const encoded = serializeContainerClipboard(copy, false)!;
  expect(deserializeContainerClipboard(encoded, false)).toEqual(copy);
  expect(serializeContainerClipboard(copy, true)).toBeNull();
  expect(deserializeContainerClipboard(encoded, true)).toBeNull();
  expect(deserializeContainerClipboard('bad', true)).toBeNull();
  const link = { kind: 'live' as const, entityId: 'a', isSecret: false };
  expect(deserializeContainerClipboard(serializeContainerClipboard(link, true)!, true)).toEqual(link);
});

const seed: DeletionState = {
  containerId: 'parent',
  prose: 'local',
  sourceRevision: 1,
  version: 0,
  owned: [
    { id: 'a', revision: 1, text: 'private', isSecret: true, markers: [{ startUtf16: 0, endUtf16: 7, isSecret: true }] },
    { id: 'b', revision: 1, text: 'public' },
  ],
  references: [
    { consumer: 'hidden', target: 'a', hidden: true },
    { consumer: 'view', target: 'b' },
  ],
  standalone: [],
  invalidations: [],
  tombstones: [],
};
const extra = { consumer: 'extra', target: 'b' };
const events = ['inspect', 'cancel', 'insert', 'remove', 'commit'] as const;
type Event = (typeof events)[number];
function advance(s: DeletionState, event: Event, token: string) {
  const command: DeletionCommand =
    event === 'commit'
      ? {
          kind: event,
          operation_id: 'op',
          impactToken: token,
          decisions: { a: 'keep_standalone', b: 'invalidate_everywhere' },
        }
      : event === 'inspect' || event === 'cancel'
        ? { kind: event, full: true }
        : { kind: event, reference: extra };
  const result = deletionStep(s, command);
  if (event === 'cancel' || event === 'inspect' || result.status === 'stale_impact' || s.receipt)
    expect(result.state).toBe(s);
  if (result.state.receipt) {
    const r = result.state;
    expect([r.prose, r.owned]).toEqual(['', []]);
    expect(r.standalone).toEqual([seed.owned[0]]);
    for (const ref of r.references)
      if (r.tombstones.includes(ref.target)) expect(r.invalidations).toContainEqual(ref);
    expect(
      deletionStep(r, { kind: 'commit', operation_id: 'op', impactToken: token, decisions: {} }).state,
    ).toBe(r);
  }
  return result;
}
test('bounded DFS depth 5 covers stale, cancel, mixed commit and retry', () => {
  const statuses = new Set<string>();
  const outcomes = new Set<string>();
  function visit(s: DeletionState, token: string, depth: number) {
    // Even at the depth bound a fresh inspection must allow a decision.
    const retry = deletionStep(s, { kind: 'commit', operation_id: 'op',
      impactToken: inspectDeletion(s, true).impactToken, decisions: {}, defaultDecision: 'keep_standalone' });
    if (retry.status !== 'retired') throw Error('Deadlock at ' + JSON.stringify(s));
    if (!depth) return;
    for (const event of events) {
      const r = advance(s, event, token);
      statuses.add(r.status);
      if (s.receipt && event === 'commit' && r.status === 'retired') outcomes.add('replayed');
      if (token && r.status === 'stale_impact') outcomes.add('backlink race');
      if (token && r.status === 'cancelled') outcomes.add('abandoned');
      const next = event === 'cancel' ? '' : event === 'inspect' ? inspectDeletion(s, true).impactToken : token;
      visit(r.state, next, depth - 1);
    }
  }
  visit(seed, '', 5);
  expect([...outcomes].sort()).toEqual(['abandoned', 'backlink race', 'replayed']);
  expect(statuses).toContain('retired');
  expect(statuses).toContain('stale_impact');
  for (const [full, streamer] of [
    [false, false],
    [true, true],
  ] as const)
    expect(JSON.stringify(inspectDeletion(seed, full, streamer))).not.toMatch(/hidden|private/);
});
test('stateful backlink races seed 103104, 100 runs, up to 30 commands', () => {
  type Model = { extra: boolean; fresh: boolean; retired: boolean };
  type Real = { state: DeletionState; token: string };
  const command = fc.constantFrom(...events).map(
    (event): fc.Command<Model, Real> => ({
      check: () => true,
      toString: () => event,
      run(model, real) {
        const result = advance(real.state, event, real.token);
        if (!model.retired) {
          if (event === 'inspect') {
            real.token = inspectDeletion(real.state, true).impactToken;
            model.fresh = true;
          }
          if (event === 'cancel') {
            real.token = '';
            model.fresh = false;
          }
          if (event === 'insert' || event === 'remove') {
            if (model.extra !== (event === 'insert')) model.fresh = false;
            model.extra = event === 'insert';
          }
          if (event === 'commit') {
            expect(result.status).toBe(model.fresh ? 'retired' : 'stale_impact');
            model.retired = model.fresh;
          }
        }
        real.state = result.state;
      },
    }),
  );
  fc.assert(
    fc.property(fc.commands([command], { maxCommands: 30 }), (commands) =>
      fc.modelRun(
        () => ({ model: { extra: false, fresh: false, retired: false }, real: { state: seed, token: '' } }),
        commands,
      ),
    ),
    { seed: 103104, numRuns: 100, verbose: true },
  );
});

test('batch choice flags direct consumers and preserves independent markers', () => {
  const state = { ...seed, references: [...seed.references, { target: 'parent', consumer: 'direct' }] };
  const impactToken = inspectDeletion(state, true).impactToken;
  const command = { kind: 'commit' as const, operation_id: 'batch', impactToken, decisions: {} };
  expect(deletionStep(state, command).status).toBe('missing_decision');
  const { state: after } = deletionStep(state, { ...command, defaultDecision: 'keep_standalone' });
  expect(after.standalone).toEqual(seed.owned);
  expect(after.invalidations).toEqual([{ target: 'parent', consumer: 'direct' }]);
});

test('only complete inspections of the current source and owned revisions can commit', () => {
  const token = inspectDeletion(seed, true).impactToken;
  const commit = (state: DeletionState, impactToken = token) => deletionStep(state, {
    kind: 'commit', operation_id: 'edit', impactToken, decisions: {}, defaultDecision: 'invalidate_everywhere',
  }).status;
  expect(commit({ ...seed, sourceRevision: 2 })).toBe('stale_impact');
  expect(commit({ ...seed, owned: seed.owned.map(item => ({ ...item, revision: 2 })) })).toBe('stale_impact');
  const preview = inspectDeletion(seed, true, true).impactToken;
  expect(commit(seed, preview)).toBe('stale_impact');
  expect(inspectDeletion({ ...seed, version: 2, references: seed.references.slice(1) }).impactToken).toBe(preview);
});
