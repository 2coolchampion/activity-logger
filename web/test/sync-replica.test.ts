import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import {
  applyPull,
  emptyReplica,
  enqueue,
  type SyncReplicaState,
  type SyncSnapshotResponse,
} from '@activity-logger/core/sync';
import { openReplica, loadReplica, updateReplica, clearTextQueues, partitionEpoch } from '../src/sync/replica-db';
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
  const urls: string[] = [];
  let policy = 'p';
  const request: typeof fetch = async (url, init) => {
    if (String(url).includes('/actions/')) {
      const body = JSON.parse(String(init?.body));
      urls.push(String(url));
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
  expect(urls).toEqual(Array(2).fill('/v2/actions/trait_put?sync=1'));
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
          { details: { recordKey: 'e/#summary/global', entityId: 'e', currentRevision: 3, serverSnapshot: { data: 'server' } } },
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

test('a delayed bootstrap cannot restore a privileged partition after another tab downgrades it', async () => {
  const { db, state } = await setup();
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const view = vi.fn();
  const slow = createSyncEngine(db, undefined, view, async () => {
    started.resolve();
    return pending.promise;
  }).wake();
  await started.promise;
  const restricted = emptyReplica('t', 'restricted');
  await updateReplica(db, state, () => restricted);
  pending.resolve(Response.json(snapshot(8)));
  await slow;
  expect(await loadReplica(db, 't', 'restricted')).toEqual(restricted);
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  expect(view.mock.calls.some(([s]) => s?.policyFingerprint === 'p')).toBe(false);
  await expect(updateReplica(db, undefined, () => state)).rejects.toThrow();
  db.close();
});

test('a second tab never republishes its old graph on a partition mismatch', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  const peer = createSyncEngine(db, state, view, async () => Response.json(snapshot(2, 'restricted')));
  await updateReplica(db, state, () => emptyReplica('t', 'restricted'));
  await peer.wake();
  expect(view).toHaveBeenCalled();
  expect(view.mock.calls.some(([s]) => s?.policyFingerprint === 'p')).toBe(false);
  db.close();
});

test('offline schema creation conflicts until the owner explicitly rebases', async () => {
  const db = await openReplica(crypto.randomUUID());
  const page = snapshot(2);
  const serverSnapshot = { trait_name: '#summary', active_version: 1, schema: { type: 'number' }, sync_policy: 'eager' as const };
  page.snapshot.schemas.push(serverSnapshot);
  const sent: Record<string, unknown>[] = [];
  const engine = createSyncEngine(db, undefined, () => {}, async (_, init) => {
    if (!init?.body) return Response.json(page);
    sent.push(JSON.parse(String(init.body)));
    return sent.length === 1 ? Response.json({ details: {
      entityId: '', recordKey: 'schema/#summary', expectedBaseRevision: 0, currentRevision: 1, serverSnapshot,
    } }, { status: 409 }) : Response.json({ active_version: 2 });
  });
  const create = { action: 'schema_apply', operationId: 'new', input: { trait_name: '#summary', schema: { type: 'string' } } };
  await updateReplica(db, undefined, () => enqueue(emptyReplica('t', 'p'), create));
  await engine.wake();
  expect(sent[0]).toMatchObject({ base_version: 0 });
  expect((await loadReplica(db, 't', 'p'))?.conflicts).toMatchObject([{ local: create, serverSnapshot }]);
  await engine.applyLocalOnLatest('new');
  expect(sent[1]).toMatchObject({ base_version: 1, schema: create.input.schema });
  expect(sent[1]).not.toHaveProperty('base_revision');
  expect(sent[1].operation_id).not.toBe('new');
  db.close();
});

test('expired session pauses with durable drafts and replays them after same-policy sign-in', async () => {
  const { db, state } = await setup();
  let signedIn = false;
  const writes: string[] = [];
  const view = vi.fn();
  const engine = createSyncEngine(db, state, view, async (url, init) => {
    if (!signedIn) return new Response(null, { status: 401 });
    if (String(url).includes('/actions/')) {
      writes.push(JSON.parse(String(init?.body)).operation_id);
      return Response.json({ status: 'set' });
    }
    return Response.json(snapshot(3));
  });
  await engine.wake();
  expect(await loadReplica(db, 't', 'p')).toEqual(state);
  expect(view).toHaveBeenLastCalledWith(undefined, 'Session expired — sign in to resume');
  signedIn = true;
  await engine.wake();
  expect(writes).toEqual(['first']);
  expect((await loadReplica(db, 't', 'p'))?.outbox).toEqual([]);
  db.close();
});

test('permission revocation clears the cached graph', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  await createSyncEngine(db, state, view, async () => new Response(null, { status: 403 })).wake();
  expect(view).toHaveBeenLastCalledWith(undefined, 'Sign in');
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  db.close();
});

test('a suspended offline tab clears its displayed graph on broadcast from the downgrading tab', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { onLine: false });
  const idle = createSyncEngine(db, state, view);
  try {
    await idle.start();
    expect(view).toHaveBeenLastCalledWith(state, 'Offline');
    await updateReplica(db, state, () => emptyReplica('t', 'restricted'));
    await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith(undefined, 'Sign in'));
  } finally {
    idle.stop();
    vi.unstubAllGlobals();
    db.close();
  }
});

test('a replacement snapshot scrubs the persisted server side of a conflict', async () => {
  const { db, state } = await setup();
  let page = snapshot(2);
  const engine = createSyncEngine(db, state, () => {}, async (_, init) =>
    init?.body ? Response.json({ details: {
      recordKey: 'e/#summary/global', entityId: 'e', currentRevision: 2, expectedBaseRevision: 1,
      serverSnapshot: { data: 'protected' },
    } }, { status: 409 }) : Response.json(page));
  await engine.wake();
  expect(JSON.stringify(await loadReplica(db, 't', 'p'))).toContain('protected');
  page = snapshot(3);
  page.snapshot.traits = [];
  await engine.wake();
  expect((await loadReplica(db, 't', 'p'))?.conflicts).toMatchObject([{ local: item, serverSnapshot: null }]);
  db.close();
});

test('a new policy after expiry cannot replay a previous policy’s outbox', async () => {
  const { db, state } = await setup();
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json(snapshot(3, 'restricted')));
  const engine = createSyncEngine(db, state, () => {}, request);
  await engine.wake();
  await engine.wake();
  expect(request).toHaveBeenCalledTimes(2);
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  expect(await loadReplica(db, 't', 'restricted')).toMatchObject({ outbox: [], conflicts: [] });
  db.close();
});

test('interrupted requests reload the active partition before showing cached data', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  const engine = createSyncEngine(db, state, view, async () => {
    await updateReplica(db, state, () => emptyReplica('t', 'restricted'));
    throw new Error('Lost connection');
  });
  await engine.wake();
  expect(view).toHaveBeenLastCalledWith(undefined, 'Sign in');
  db.close();
});

test('a permanent validation rejection survives reload without blocking independent writes', async () => {
  const { db, state } = await setup();
  const second = { action: 'entity_create', operationId: 'second', input: {} };
  const sent: string[] = [];
  const request: typeof fetch = async (_, init) => {
    if (!init?.body) return Response.json(snapshot());
    const { operation_id } = JSON.parse(String(init.body));
    sent.push(operation_id);
    return operation_id === 'first'
      ? Response.json({ error: 'invalid_input', message: 'Expected a number.' }, { status: 400 })
      : Response.json({ status: 'created' });
  };
  await createSyncEngine(db, state, () => {}, request).edit(second);
  const persisted = await loadReplica(db, 't', 'p');
  expect(sent).toEqual(['first', 'second']);
  expect(persisted?.outbox).toEqual([{ ...item, status: 'rejected', error: 'Expected a number.' }]);
  const retry = createSyncEngine(db, persisted, () => {}, request);
  await retry.wake();
  expect(sent).toEqual(['first', 'second']);
  await retry.discardRejected('first');
  expect((await loadReplica(db, 't', 'p'))?.outbox).toEqual([]);
  db.close();
});

test('a tenant switch drops the previous graph and recovers the destination’s own pending writes', async () => {
  const { db, state } = await setup();
  const other = enqueue(emptyReplica('another', 'p'), { ...item, operationId: 'second' });
  await updateReplica(db, undefined, () => other);
  const writes: string[] = [];
  const engine = createSyncEngine(db, state, () => {}, async (url, init) => {
    if (String(url).includes('/actions/')) {
      writes.push(JSON.parse(String(init?.body)).operation_id);
      return Response.json({ status: 'set' });
    }
    return Response.json({ ...snapshot(2), tenantId: 'another' });
  });
  await engine.wake();
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  expect(writes).toEqual(['second']);
  db.close();
});

test('explicit logout removes the local partition even if the session already expired', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
  const engine = createSyncEngine(db, state, view, request);
  await engine.logout();
  expect(request).toHaveBeenCalledWith('/v2/session/logout', expect.objectContaining({ method: 'POST' }));
  expect(view).toHaveBeenLastCalledWith(undefined, 'Sign in');
  expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  db.close();
});

test('a delayed conflict cannot restore server data redacted by another tab', async () => {
  const { db, state } = await setup();
  const view = vi.fn();
  const engine = createSyncEngine(db, state, view, async (_, init) => {
    if (!init?.body) return Response.json(snapshot());
    const redacted = snapshot(3);
    redacted.snapshot.traits = [];
    await updateReplica(db, state, (current) => current && applyPull(current, redacted));
    return Response.json({ details: {
      recordKey: 'e/#summary/global', entityId: 'e', currentRevision: 2, expectedBaseRevision: 1,
      serverSnapshot: { data: 'redacted by peer' },
    } }, { status: 409 });
  });
  await engine.wake();
  expect(JSON.stringify(view.mock.calls)).not.toContain('redacted by peer');
  expect((await loadReplica(db, 't', 'p'))?.conflicts).toMatchObject([{ local: item, serverSnapshot: null }]);
  db.close();
});

test('graph replicas never persist live text, and logout clears all partitions and fences stale pulls', async () => {
  const {db,state} = await setup();
  const page = snapshot(2);
  page.snapshot.textStreams = [{entity_id:'e',plain_text:'Ω',revision:1,spans:[],redacted:false}];
  await updateReplica(db,state,s=>s && applyPull(s,page));
  expect(JSON.stringify(await loadReplica(db,'t','p'))).not.toContain('Ω');
  const other = emptyReplica('other','privileged');
  await updateReplica(db,undefined,()=>other);
  const epoch = await partitionEpoch(db);
  const view = vi.fn();
  vi.stubGlobal('window',new EventTarget());
  vi.stubGlobal('navigator',{onLine:false});
  const idle = createSyncEngine(db,other,view);
  try {
    await idle.start();
    await createSyncEngine(db,state,vi.fn(),async()=>Response.json({})).logout();
    await vi.waitFor(()=>expect(view).toHaveBeenLastCalledWith(undefined,'Sign in'));
    expect(await loadReplica(db,'t','p')).toBeUndefined();
    expect(await loadReplica(db,'other','privileged')).toBeUndefined();
    await expect(updateReplica(db,undefined,()=>other,epoch)).rejects.toThrow();
  } finally {
    idle.stop();
    vi.unstubAllGlobals();
    db.close();
  }
});

test('revoke before session restore removes both prior editor queues without touching other settings',()=>{
  const storage = Object.assign({
    removeItem(key:string){Reflect.deleteProperty(this,key);}
  },{
    'tenant:2026-11-02T12:00:00.000Z:e:primary':'[[123]]',
    'tenant:2026-11-02T12:00:00.000Z:other:secondary':'[[123]]',
    'text-selection':'e',
    'text-streamer':'1',
  });
  clearTextQueues(storage);
  expect(Object.keys(storage).sort()).toEqual(['removeItem','text-streamer']);
});

test('upgrading a cached graph drops privileged text while preserving T4 drafts', async () => {
  const name = crypto.randomUUID();
  const legacy = enqueue(applyPull(emptyReplica('t','p'),snapshot()),item);
  legacy.snapshot.textStreams = [{entity_id:'e',plain_text:'Ω',revision:1,spans:[],redacted:false}];
  await new Promise<void>((resolve,reject)=>{
    const open = indexedDB.open(name,2);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('session');
      open.result.createObjectStore('replicas',{keyPath:['tenantId','policyFingerprint']}).put(legacy);
    };
    open.onsuccess = () => {open.result.close();resolve();};
    open.onerror = () => reject(open.error);
  });
  const db = await openReplica(name);
  const saved = await loadReplica(db,'t','p');
  expect(saved?.snapshot.textStreams).toBeUndefined();
  expect(saved?.outbox).toEqual([item]);
  db.close();
});

test('a forbidden logout still removes cached graph data',async()=>{
  const {db,state} = await setup();
  const view = vi.fn();
  await createSyncEngine(db,state,view,async()=>new Response(null,{status:403})).logout();
  expect(view).toHaveBeenLastCalledWith(undefined,'Sign in');
  expect(await loadReplica(db,'t','p')).toBeUndefined();
  db.close();
});
