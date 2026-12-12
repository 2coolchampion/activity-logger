import fc from 'fast-check';
import { expect, test } from 'vitest';
import {
  acknowledge,
  applyPull,
  emptyReplica,
  enqueue,
  hydrateLazy,
  rejectEdit,
  resolveEdit,
  type SyncReplicaState,
  type SyncTrait,
} from '../src/sync-protocol.ts';

const seed = 98003,
  maxCommands = 60,
  numRuns = 200,
  depth = 9;
const events = [
  'edit',
  'race',
  'lose',
  'send',
  'tick',
  'oldTick',
  'compact',
  'keep',
  'rebase',
  'downgrade',
  'lazy',
] as const;
type Event = (typeof events)[number];
// The oracle tracks only scalar revisions and edit ownership. The implementation
// uses actual replica pages, immutable outbox transitions and operation receipts.
interface Model {
  server: number;
  seen: number;
  floor: number;
  pending: number | null;
  conflict: number | null;
  accepted: boolean;
  secret: boolean;
  hydrated: boolean;
}
function model(): Model {
  return {
    server: 1,
    seen: 1,
    floor: 0,
    pending: null,
    conflict: null,
    accepted: false,
    secret: true,
    hydrated: false,
  };
}
function enabled(m: Model, e: Event) {
  switch (e) {
    case 'edit':
      return !m.pending && !m.conflict;
    case 'keep':
    case 'rebase':
      return !!m.conflict;
    case 'send':
    case 'lose':
      return !!m.pending;
    case 'compact':
      return m.server > m.seen && m.floor < m.server;
    case 'downgrade':
      return m.secret;
    case 'lazy':
      return !m.hydrated;
    default:
      return true;
  }
}
function reference(m: Model, e: Event) {
  switch (e) {
    case 'race':
      m.server++;
      break;
    case 'edit':
      m.pending = m.seen;
      break;
    case 'send':
    case 'lose':
      if (!m.accepted && m.server !== m.pending) {
        m.conflict = m.server;
        m.pending = null;
      } else {
        if (!m.accepted) m.server++;
        m.accepted = e === 'lose';
        if (!m.accepted) m.pending = null;
      }
      break;
    case 'tick':
      if (m.floor > m.seen) m.hydrated = false;
      m.seen = m.server;
      break;
    case 'compact':
      m.floor = m.server;
      break;
    case 'rebase':
      m.pending = m.conflict;
      m.conflict = null;
      break;
    case 'keep':
      m.conflict = null;
      break;
    case 'downgrade':
      Object.assign(m, {
        secret: false,
        pending: null,
        conflict: null,
        accepted: false,
        seen: m.server,
        hydrated: false,
      });
      break;
    case 'lazy':
      m.hydrated = true;
      break;
  }
}
const trait = (name: string, revision: number): SyncTrait => ({
  entity_id: 'e',
  trait_name: name,
  scope: 'global',
  revision,
  sync_policy: name === '#run-log' ? 'lazy' : 'eager',
});
function snapshot(revision: number, privileged: boolean, floor = 0) {
  return {
    tenantId: 't',
    policyFingerprint: privileged ? 'full' : 'limited',
    mode: 'snapshot' as const,
    snapshotSeq: revision,
    compactionFloorSeq: floor,
    snapshot: {
      entities: [],
      edges: [],
      schemas: [],
      lazyTraitsByEntity: { e: ['#run-log'] },
      traits: [
        { ...trait('summary', revision), data: revision },
        trait('#run-log', 1),
        ...(privileged ? [{ ...trait('hidden', 1), data: 'private' }] : []),
      ],
    },
  };
}
function real() {
  return {
    replica: applyPull(emptyReplica('t', 'full'), snapshot(1, true)),
    log: ['initial'],
    floor: 0,
    nonce: 0,
  };
}
type Real = ReturnType<typeof real>;
function step(r: Real, e: Event) {
  let s: SyncReplicaState = r.replica;
  const id = () => String(++r.nonce);
  const item = s.outbox[0];
  const current = r.log.length;
  switch (e) {
    case 'race':
      r.log.push('peer');
      break;
    case 'edit':
      s = enqueue(s, {
        action: 'trait_put',
        operationId: id(),
        input: { data: 'mine' },
        baseRevision: s.snapshot.traits[0]?.revision,
      });
      break;
    case 'lose':
    case 'send':
      if (!item) throw Error('Missing pending edit');
      if (!r.log.includes(item.operationId) && item.baseRevision !== current) {
        s = rejectEdit(s, item.operationId, {
          entityId: 'e',
          recordKey: 'e/summary/global',
          expectedBaseRevision: item.baseRevision ?? 0,
          currentRevision: current,
          serverSnapshot: { data: current },
        });
      } else {
        if (!r.log.includes(item.operationId)) r.log.push(item.operationId);
        if (e === 'send') s = acknowledge(s, item.operationId);
      }
      break;
    case 'compact':
      r.floor = current;
      break;
    case 'downgrade':
      s = applyPull(s, snapshot(current, false, r.floor));
      break;
    case 'tick':
    case 'oldTick': {
      const end = e === 'oldTick' ? 1 : current;
      if (s.cursor < r.floor && e === 'tick')
        s = applyPull(s, snapshot(current, s.policyFingerprint === 'full', r.floor));
      else
        s = applyPull(s, {
          mode: 'delta',
          tenantId: 't',
          policyFingerprint: s.policyFingerprint,
          afterSeq: 0,
          latestSeq: end,
          nextSeq: end,
          compactionFloorSeq: r.floor,
          entries: r.log.slice(0, end).map((_, i) => ({
            seq: i + 1,
            recordKind: 'trait',
            opKind: 'upsert',
            recordKey: 'e/summary/global',
            revision: i + 1,
            payload: { ...trait('summary', i + 1), data: i + 1 },
          })),
        });
      break;
    }
    case 'lazy':
      s = hydrateLazy(s, [{ ...trait('#run-log', 1), data: 'history' }]);
      break;
    case 'keep':
    case 'rebase':
      s = resolveEdit(s, s.conflicts[0]?.local.operationId ?? '', e === 'keep' ? undefined : id());
      break;
  }
  r.replica = s;
}
function check(m: Model, r: Real, e: Event) {
  reference(m, e);
  step(r, e);
  const s = r.replica;
  const local = r.log.filter((op) => op !== 'peer');
  if (
    r.log.length !== m.server ||
    new Set(local).size !== local.length ||
    s.cursor !== m.seen ||
    s.snapshot.traits[0]?.data !== m.seen ||
    (s.outbox[0]?.baseRevision ?? null) !== m.pending ||
    (s.conflicts[0]?.currentRevision ?? null) !== m.conflict ||
    (s.snapshot.traits[1]?.data === 'history') !== m.hydrated ||
    JSON.stringify(s).includes('private') !== m.secret
  )
    throw Error(JSON.stringify({ e, m, r }));
}
test('stateful sync traces shrink to named commands', () => {
  console.info({ seed, maxCommands, numRuns });
  const commands = events.map((e) =>
    fc.constant<fc.Command<Model, Real>>({
      check: (m) => enabled(m, e),
      run: (m, r) => check(m, r, e),
      toString: () => e,
    }),
  );
  fc.assert(
    fc.property(fc.commands(commands, { maxCommands }), (cmds) =>
      fc.modelRun(() => ({ model: model(), real: real() }), cmds),
    ),
    { seed, numRuns, verbose: true },
  );
});
test('bounded breadth-first exploration with shortest counterexamples', () => {
  const queue = [{ m: model(), r: real(), trace: [] as Event[] }];
  const visited = new Set<string>(),
    outcomes = new Set<string>();
  for (const { m, r, trace } of queue) {
    const key = JSON.stringify([m, r.log, r.replica.outbox, r.replica.conflicts]);
    if (visited.has(key)) continue;
    visited.add(key);
    const choices = events.filter((e) => enabled(m, e));
    if (!choices.some((e) => (m.conflict ? e === 'keep' : m.pending ? e === 'send' : e === 'edit')))
      throw Error('Deadlock ' + trace);
    if (trace.length === depth) continue;
    for (const e of choices) {
      const next = { m: { ...m }, r: { ...r, log: [...r.log] }, trace: [...trace, e] };
      try {
        check(next.m, next.r, e);
      } catch (error) {
        throw Error('Shortest trace ' + next.trace.join(' → '), { cause: error });
      }
      if (e === 'send' && m.accepted) outcomes.add('replay');
      if (e === 'tick' && m.pending && m.seen < m.floor) outcomes.add('bootstrap');
      if (e === 'oldTick' && m.seen > 1) outcomes.add('reorder');
      if (next.m.conflict) outcomes.add('conflict');
      outcomes.add(e);
      queue.push(next);
    }
  }
  console.info({ depth, visited: visited.size, seed });
  expect([...outcomes]).toEqual(
    expect.arrayContaining([...events, 'bootstrap', 'reorder', 'conflict', 'replay']),
  );
});

test.each(['e/summary/global', 'e', 'snapshot', 'downgrade'])('redaction via %s removes conflict server content', (key) => {
  const local = { operationId: 'edit', action: 'trait_put', input: { data: 'mine' } };
  const state = rejectEdit(enqueue(real().replica, local), 'edit', {
    recordKey: 'e/summary/global', entityId: 'e', expectedBaseRevision: 1, currentRevision: 2,
    serverSnapshot: { data: 'no longer authorized' },
  });
  const replacement = snapshot(3, key !== 'downgrade');
  replacement.snapshot.traits = [];
  const result = applyPull(state, key === 'snapshot' || key === 'downgrade' ? replacement : {
    tenantId: 't', policyFingerprint: 'full', compactionFloorSeq: 0, mode: 'delta',
    afterSeq: 1, nextSeq: 3, latestSeq: 3,
    entries: [{ seq: 3, recordKind: 'tombstone', opKind: 'delete', recordKey: key, revision: 3 }],
  });
  expect(JSON.stringify(result)).not.toContain('no longer authorized');
  if (key === 'downgrade') expect(result.conflicts).toEqual([]);
  else expect(result.conflicts).toMatchObject([{ local, serverSnapshot: null }]);
});
