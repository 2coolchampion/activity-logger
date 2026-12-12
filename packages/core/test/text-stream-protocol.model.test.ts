import fc from 'fast-check';
import { expect, test } from 'vitest';
import {
  events,
  initialStream,
  transition,
  restrictedRead,
  type StreamEvent,
  type StreamState,
} from '../src/text-stream-protocol.ts';

const seed = 99003,
  numRuns = 250,
  maxCommands = 60,
  depth = 8;
function invariant(s: StreamState) {
  const repaired = transition(s, 'alarm');
  const visible = restrictedRead(s);
  if (
    new Set(s.entities).size !== s.entities.length ||
    new Set(s.receipts).size !== s.receipts.length ||
    s.entities.join() !== s.projected.spans.map((m) => m.span_id).join() ||
    (s.accepted.revision !== s.projected.revision && visible !== null) ||
    (s.accepted.spans.length && visible?.includes('X')) ||
    (!s.privileged && s.accepted.spans.length && s.cache?.includes('X')) ||
    repaired.outbox ||
    repaired.rolledBack ||
    repaired.projected.revision !== s.accepted.revision ||
    repaired.entities.length !== s.accepted.spans.length ||
    repaired.receipts.length !== s.accepted.revision ||
    repaired.accepted.spans.some((m) => repaired.projected.plain_text[m.start_utf16] !== 'X')
  )
    throw Error(JSON.stringify(s));
}
type Model = { rollback: boolean; pending: boolean; owner: boolean; prefix: string; protected: number };
function enabled(s: Model, e: StreamEvent) {
  if (e === 'downgrade') return s.owner;
  if (e === 'read') return true;
  if (['alarm', 'lostAck', 'crashAfterDO'].includes(e)) return s.pending;
  return !s.pending && (s.owner || !['promote', 'overlap'].includes(e));
}
test('named commands shrink crash, replay, overlap and downgrade traces', () => {
  console.info({ seed, numRuns, maxCommands });
  const commands = events.map((e) =>
    fc.constant<fc.Command<Model, StreamState>>({
      toString: () => e,
      check: (m) => enabled(m, e),
      run(m, s) {
        if (e === 'edit') m.prefix += 'č';
        if (e === 'promote') m.protected = Math.max(1, m.protected);
        if (e === 'overlap') m.protected = 2;
        if (e === 'downgrade') m.owner = false;
        if (['edit', 'promote', 'overlap'].includes(e)) m.pending = true;
        if (e === 'crashBeforeCommit') {
          m.rollback = true;
          m.pending = true;
        }
        if (e === 'alarm' || (e === 'lostAck' && m.rollback)) {
          m.pending = false;
          m.rollback = false;
        }
        Object.assign(s, transition(s, e));
        invariant(s);
        const expected = m.prefix + ['XΩ', '[REDACTED]Ω', '[REDACTED]'][m.protected];
        if (restrictedRead(transition(s, 'alarm')) !== expected || Boolean(s.outbox) !== m.pending)
          throw Error(e);
      },
    }),
  );
  fc.assert(
    fc.property(fc.commands(commands, { maxCommands }), (trace) =>
      fc.modelRun(
        () => ({
          model: { rollback: false, pending: false, owner: true, prefix: '', protected: 0 },
          real: initialStream(),
        }),
        trace,
      ),
    ),
    { seed, numRuns, verbose: true },
  );
});

test('bounded BFS checks every cut including duplicate delivery after a lost ack', () => {
  const queue = [{ s: initialStream(), trace: [] as StreamEvent[] }];
  const seen = new Set<string>(),
    visited = new Set<string>();
  for (const { s, trace } of queue) {
    const key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      invariant(s);
    } catch (error) {
      throw Error('Shortest trace ' + trace.join(' → '), { cause: error });
    }
    const progress = transition(s, s.outbox ? 'alarm' : 'edit');
    if (progress === s) throw Error('Deadlock ' + trace);
    if (trace.length === depth) continue;
    for (const event of events) {
      const next = transition(s, event);
      if (event === 'alarm' && s.rolledBack && !next.outbox) visited.add('discarded');
      if (event === 'crashAfterDO' && !next.resident && next.accepted.revision > next.projected.revision)
        visited.add('restart');
      if (event === 'lostAck' && s.receipts.includes(s.outbox ?? -1)) visited.add('replayed');
      if (next.accepted.spans.length > 1) visited.add('overlapping');
      queue.push({ s: next, trace: [...trace, event] });
    }
  }
  console.info({ depth, states: seen.size });
  expect([...visited].sort()).toEqual(['discarded', 'overlapping', 'replayed', 'restart']);
});
