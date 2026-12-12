import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import {
  applyPull,
  emptyReplica,
  enqueue,
  type SyncReplicaState,
  type SyncSnapshotResponse,
} from '@activity-logger/core/sync';
import { openReplica, loadReplica, updateReplica } from '../src/sync/replica-db';
import { createSyncEngine } from '../src/sync/sync-engine';

const snapshot = (seq = 1, policyFingerprint = 'p'): SyncSnapshotResponse => ({
  mode: 'snapshot',
  tenantId: 't',
  policyFingerprint,
  snapshotSeq: seq,
  compactionFloorSeq: seq,
  snapshot: {
    entities: [],
    edges: [],
    schemas: [],
    lazyTraitsByEntity: { e: ['#run-log'] },
    traits: [
      {
        entity_id: 'e',
        trait_name: '#summary',
        scope: 'global',
        revision: seq,
        sync_policy: 'eager',
        data: 'server',
      },
      { entity_id: 'e', trait_name: '#run-log', scope: 'global', revision: 1, sync_policy: 'lazy' },
    ],
  },
});
const item = {
  operationId: 'first',
  action: 'trait_put',
  baseRevision: 1,
  input: { entity_id: 'e', trait_name: '#summary', data: 'local' },
};
async function setup() {
  const name = crypto.randomUUID();
  const db = await openReplica(name);
  const initial = enqueue(applyPull(emptyReplica('t', 'p'), snapshot()), item);
  await updateReplica(db, undefined, () => initial);
  db.close();
  const reopened = await openReplica(name);
  const state = await loadReplica(reopened, 't', 'p');
  expect(state).toEqual(initial);
  return { db: reopened, state };
}
test('lost ack, reload, idempotent replay, bootstrap and policy wipe', async () => {
  const { db, state } = await setup();
  const ids = new Set<string>();
  const sent: string[] = [];
  let policy = 'p';
  const request: typeof fetch = async (url, init) => {
    if (String(url).includes('/actions/')) {
      const body = JSON.parse(String(init?.body));
      sent.push(body.operation_id);
      ids.add(body.operation_id);
      if (sent.length === 1) throw Error('lost ack');
      return Response.json({ status: 'set' });
    }
    return Response.json(snapshot(5, policy));
  };
  const engine = createSyncEngine(db, state, () => {}, request);
  await engine.wake();
  const restored = await loadReplica(db, 't', 'p');
  expect(restored).toMatchObject({ cursor: 5, outbox: [item] });
  const retry = createSyncEngine(db, restored, () => {}, request);
  await retry.wake();
  expect(sent).toEqual(['first', 'first']);
  expect(ids.size).toBe(1);
  expect((await loadReplica(db, 't', 'p'))?.outbox).toEqual([]);
  policy = 'restricted';
  await retry.wake();
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  await expect(updateReplica(db, restored, () => restored)).rejects.toThrow();
  db.close();
});
test.each(['keep', 'rebase'])('persist conflict and explicitly %s', async (choice) => {
  const { db, state } = await setup();
  let local: SyncReplicaState | undefined;
  const writes: (typeof item.input)[] = [];
  const request: typeof fetch = async (url, init) => {
    if (!String(url).includes('/actions/')) return Response.json(snapshot(3));
    writes.push(JSON.parse(String(init?.body)));
    return writes.length === 1
      ? Response.json(
          { details: { currentRevision: 3, serverSnapshot: { data: 'server' } } },
          { status: 409 },
        )
      : Response.json({ status: 'set' });
  };
  await createSyncEngine(db, state, (s) => (local = s), request).wake();
  const cached = await loadReplica(db, 't', 'p');
  expect(cached?.conflicts).toMatchObject([{ local: item, serverSnapshot: { data: 'server' } }]);
  const engine = createSyncEngine(db, cached, (s) => (local = s), request);
  if (choice === 'keep') {
    await engine.keepServer('first');
    expect(writes).toHaveLength(1);
  } else {
    await engine.applyLocalOnLatest('first');
    expect(writes[1]).toMatchObject({
      base_revision: 3,
      operation_id: expect.not.stringMatching(/^first$/),
      data: 'local',
    });
  }
  expect(local).toMatchObject({ outbox: [], conflicts: [] });
  db.close();
});
test('lazy content is hydrated only on request', async () => {
  const db = await openReplica(crypto.randomUUID());
  const request = vi.fn(async (url: RequestInfo | URL) =>
    Response.json(
      String(url).includes('/lazy')
        ? {
            tenantId: 't',
            policyFingerprint: 'p',
            traits: [{ ...snapshot().snapshot.traits[1], data: 'history' }],
          }
        : snapshot(),
    ),
  );
  const engine = createSyncEngine(db, undefined, () => {}, request);
  await engine.wake();
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await loadReplica(db, 't', 'p'))).not.toContain('history');
  await engine.loadLazy('e', '#run-log');
  expect(JSON.stringify(await loadReplica(db, 't', 'p'))).toContain('history');
  db.close();
});

test('downgrading one tenant leaves unrelated pending edits isolated', async () => {
  const { db, state } = await setup();
  const other = enqueue(emptyReplica('another', 'p'), item);
  await updateReplica(db, undefined, () => other);
  await updateReplica(db, state, () => emptyReplica('t', 'new'));
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  expect(await loadReplica(db, 'another', 'p')).toEqual(other);
  db.close();
});
