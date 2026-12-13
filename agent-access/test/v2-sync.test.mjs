import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { acknowledge, applyPull, emptyReplica, enqueue } from '@activity-logger/core/sync';
import { PostgresActionStore } from '@activity-logger/core/postgres';
import { startGraph } from './graph-worker.mjs';
import { authorize, registerClient } from './query-worker.mjs';

test('graph pull, visibility, CAS, hibernation and missed notifications', { timeout: 120000 }, async (t) => {
  const { worker, db } = await startGraph(t, { tenantSync: true });
  const { origin } = worker;
  const reader = await authorize(t, worker, await registerClient(origin), 'graph:read');
  const bearer = { Authorization: 'Bearer ' + reader.tokens.access_token };
  const login = await fetch(origin + '/v2/session/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: worker.ownerCode, allow_secret: true }),
  });
  assert.equal(login.status, 200);
  const headers = {
    Origin: origin,
    Cookie: login.headers.get('set-cookie').split(';')[0],
    'Content-Type': 'application/json',
  };
  const post = (name, input = {}) =>
    fetch(origin + '/v2/actions/' + name + '?sync=1', {
      method: 'POST',
      headers,
      body: JSON.stringify({ operation_id: crypto.randomUUID(), ...input }),
    });
  async function write(name, input) {
    const response = await post(name, input);
    assert.equal(response.status, 200);
    assert.ok(Number(response.headers.get('X-Sync-Seq')) > 0);
    return response.json();
  }
  async function pull(query = '', as = headers) {
    const response = await fetch(origin + '/v2/sync' + query, { headers: as });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return response.json();
  }
  const connect = () =>
    new WebSocket(origin.replace('http:', 'ws:') + '/v2/sync/ws', {
      headers: { Origin: origin, Cookie: headers.Cookie },
    });
  const tick = async (socket) => {
    const [event] = await once(socket, 'message', { signal: AbortSignal.timeout(10000) });
    return JSON.parse(event.data);
  };
  const socket = connect();
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
  const first = tick(socket);
  const { entity_id } = await write('entity_create');
  assert.deepEqual(await first, { type: 'sync_tick', seq: 1 });
  socket.close();
  const key = { entity_id, trait_name: '#summary' };
  await write('schema_apply', { trait_name: key.trait_name, schema: {} });
  await write('trait_put', { ...key, data: 'first' });
  const results = await Promise.all(
    ['a', 'b'].map((data) => post('trait_put', { ...key, data, base_revision: 1 })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const conflict = await results.find((r) => r.status === 409).json();
  assert.equal(conflict.error, 'conflict');
  assert.equal(conflict.details.currentRevision, 2);
  assert.ok(['a', 'b'].includes(conflict.details.serverSnapshot.data));
  await write('schema_apply', { trait_name: '#run-log', schema: {}, sync_policy: 'lazy' });
  await write('trait_put', { entity_id, trait_name: '#run-log', data: 'history' });
  const snapshot = await pull();
  assert.equal(snapshot.mode, 'snapshot');
  assert.equal(snapshot.snapshotSeq, 6);
  assert.ok(!JSON.stringify(snapshot).includes('history'));
  assert.equal((await pull('/lazy?entity_id=' + entity_id)).traits[0].data, 'history');
  assert.deepEqual(
    (await pull('?after=1')).entries.map((e) => e.seq),
    [2, 3, 4, 5, 6],
  );
  const protect = {
    operation_id: crypto.randomUUID(),
    entity_id,
    is_secret: true,
    base_revision: 1,
    source_sensor_id: 'classified',
  };
  const initial = applyPull(emptyReplica(snapshot.tenantId, snapshot.policyFingerprint), snapshot);
  const pending = enqueue(initial, { operationId: protect.operation_id, action: 'entity_update', input: protect });
  const receipt = await write('entity_update', protect);
  const restricted = await pull('?after=1&include_lazy=true', bearer);
  assert.notEqual(restricted.policyFingerprint, snapshot.policyFingerprint);
  assert.doesNotMatch(JSON.stringify(restricted), /classified|history|first/);
  assert.equal(restricted.entries.at(-1).recordKind, 'tombstone');
  assert.deepEqual((await pull('/lazy?entity_id=' + entity_id, bearer)).traits, []);
  assert.deepEqual((await pull('', bearer)).snapshot.entities, []);
  const before = connect();
  assert.deepEqual(await tick(before), { type: 'sync_tick', seq: 7 });
  before.close();
  await worker.start();
  const restarted = connect();
  assert.deepEqual(await tick(restarted), { type: 'sync_tick', seq: 7 });
  restarted.close();
  assert.equal((await pull('?after=6')).entries[0].seq, 7);
  // Reconnect with an unacknowledged operation and a cursor below the floor.
  await new PostgresActionStore(db).compactSyncLog(snapshot.tenantId, 7);
  const restored = applyPull(pending, await pull('?after=' + pending.cursor));
  assert.equal(restored.cursor, 7);
  assert.deepEqual(restored.outbox, pending.outbox);
  assert.equal(applyPull(restored, snapshot), restored);
  const [item] = restored.outbox;
  const retry = await post(item.action, item.input);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), receipt);
  assert.deepEqual(acknowledge(restored, item.operationId).outbox, []);
  for (const as of [headers, bearer]) {
    const recovered = await pull('?after=1', as);
    assert.equal(recovered.mode, 'snapshot');
    assert.equal(recovered.snapshotSeq, 7);
    assert.equal(recovered.compactionFloorSeq, 7);
    assert.deepEqual(recovered.snapshot.entities.map(e => e.entity_id), as === headers ? [entity_id] : []);
    if (as === bearer) assert.doesNotMatch(JSON.stringify(recovered), /classified|history|first/);
    assert.deepEqual((await pull('?after=7', as)).entries, []);
  }
});

test('logout, policy expiry, revocation and credential rotation stop socket hints', { timeout: 120000 }, async (t) => {
  const { worker, db } = await startGraph(t, { tenantSync: true });
  const { origin } = worker;
  async function login() {
    const response = await fetch(origin + '/v2/session/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: worker.ownerCode }),
    });
    assert.equal(response.status, 200);
    return { Origin: origin, Cookie: response.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  }
  const writer = await login();
  const { connection_id } = (await db.query('SELECT connection_id FROM connection_policies')).rows[0];
  for (const cause of ['logout', 'expiry', 'revocation', 'rotation']) {
    const headers = await login();
    const { rows } = await db.query('SELECT last_seq FROM tenant_sync_state');
    const seq = Number(rows[0]?.last_seq ?? 0);
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/v2/sync/ws', {
      headers: { Origin: origin, Cookie: headers.Cookie },
    });
    const [initial] = await once(socket, seq > 0 ? 'message' : 'open', { signal: AbortSignal.timeout(10000) });
    if (seq > 0) assert.deepEqual(JSON.parse(initial.data), { type: 'sync_tick', seq }, cause);
    // Exercise both directions of Wrangler's hibernatable socket proxy before revoking access.
    const pong = once(socket, 'message', { signal: AbortSignal.timeout(10000) });
    socket.send('ping');
    assert.equal((await pong)[0].data, 'pong', cause);
    const events = [];
    socket.addEventListener('message', ({ data }) => events.push(data));
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(10000) });
    if (cause === 'logout') {
      const response = await fetch(origin + '/v2/session/logout', { method: 'POST', headers });
      assert.equal(response.status, 200);
    } else if (cause === 'rotation') {
      await db.query("UPDATE tenants SET owner_hash='old-owner'");
      await login();
    } else {
      const field = cause === 'expiry' ? 'expires_at' : 'revoked_at';
      await db.query('UPDATE connection_policies SET ' + field + '=now() WHERE connection_id<>$1', [connection_id]);
      const response = await fetch(origin + '/v2/actions/entity_create', {
        method: 'POST', headers: writer, body: JSON.stringify({ operation_id: crypto.randomUUID() }),
      });
      assert.equal(response.status, 200);
    }
    const [event] = await closed;
    assert.equal(event.code, 1008, cause);
    assert.deepEqual(events, [], cause);
  }
});

test('socket delivery checks the hibernated credential before every tick', async () => {
  const { deliver } = await import('../src/sync-sockets.ts');
  const credential = { connectionId: 'reader', expiresAtMs: Date.now() + 60000, credentialEpoch: 2 };
  const active = new Map([['reader', 2]]);
  const events = [];
  const socket = {
    deserializeAttachment: () => credential,
    send: (data) => events.push(JSON.parse(data)),
    close: (code, reason) => events.push({ code, reason }),
  };
  deliver(socket, { seq: 5, active });
  deliver(socket, { connectionId: 'reader' });
  deliver(socket, { minCredentialEpoch: 3 });
  deliver(socket, { seq: 6, active: new Map() });
  credential.expiresAtMs = Date.now();
  deliver(socket, { seq: 7, active });
  const revoked = { code: 1008, reason: 'revoked' };
  assert.deepEqual(events, [{ type: 'sync_tick', seq: 5 }, revoked, revoked, revoked, revoked]);
});
