import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { startGraph } from './graph-worker.mjs';
import { authorize, registerClient } from './query-worker.mjs';

test('graph pull, visibility, CAS, hibernation and missed notifications', { timeout: 120000 }, async (t) => {
  const { worker } = await startGraph(t, { tenantSync: true });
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
    fetch(origin + '/v2/actions/' + name, {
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
  await write('entity_update', {
    entity_id,
    is_secret: true,
    base_revision: 1,
    source_sensor_id: 'classified',
  });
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
});
