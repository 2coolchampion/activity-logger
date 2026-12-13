import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { loroEngine } from '@activity-logger/text-stream';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

test('live peers, projection repair and restricted HTTP, sync and MCP', { timeout: 120000 }, async (t) => {
  // Register before startGraph so peers can finish closing while Wrangler is running.
  const closePeers = [];
  t.after(() => Promise.all(closePeers.map((close) => close())));
  const { worker, db } = await startGraph(t, { textStreams: true });
  const { origin } = worker;
  const registration = await registerClient(origin);
  const reader = await authorize(t, worker, registration, 'graph:read');
  const writer = await authorize(t, worker, registration, 'graph:read graph:write');
  const owner = await authorize(t, worker, registration, 'graph:read graph:write graph:read-secret', {
    grantSecret: true,
  });
  const headers = (as) => ({
    Authorization: 'Bearer ' + as.tokens.access_token,
    'Content-Type': 'application/json',
  });
  const get = (path, as = owner) => fetch(origin + path, { headers: headers(as) });
  const post = (path, input, as = owner) =>
    fetch(origin + path, { method: 'POST', headers: headers(as), body: JSON.stringify(input) });
  const { entity_id } = await (await post('/v2/actions/entity_create', { operation_id: 'create' })).json();
  const path = '/v2/text/' + entity_id;
  const target = { entity_id };
  const restricted = async (response) => {
    assert.equal(response.status, 200);
    const row = await response.json();
    assert.doesNotMatch(JSON.stringify(row), /Ω|snapshot_bytes|anchor_json|snapshotBytes|update_bytes/);
    return row;
  };
  const denial = await new Promise((resolve, reject) => {
    const upgrade = request(origin + path + '/ws', {
      headers: {
        ...headers(reader),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    upgrade.once('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    upgrade.once('upgrade', (_, socket) => {
      socket.destroy();
      reject(Error('Restricted socket opened'));
    });
    upgrade.once('error', reject);
    upgrade.end();
  });
  assert.equal(denial, 403);
  assert.equal((await get(path)).status, 503);
  async function connect() {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + path + '/ws', { headers: headers(owner) });
    socket.binaryType = 'arraybuffer';
    const doc = loroEngine.create();
    let revision = -1;
    socket.onmessage = ({ data }) => {
      if (typeof data === 'string') revision = JSON.parse(data).revision ?? revision;
      else doc.applyUpdate(new Uint8Array(data));
    };
    closePeers.push(async () => {
      socket.onmessage = null;
      doc.dispose();
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
      socket.close();
      await closed;
    });
    await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
    return {
      socket,
      doc,
      async wait(n) {
        for (let i = 0; revision < n && i < 200; i++) await sleep(50);
        assert.equal(revision, n);
      },
      insert(at, text) {
        const before = doc.version();
        doc.replace(at, at, text);
        socket.send(doc.exportUpdate(before));
      },
    };
  }
  const large = await connect();
  await large.wait(0);
  const tooBig = once(large.socket, 'close', { signal: AbortSignal.timeout(10000) });
  large.socket.send(new Uint8Array(512 * 1024 + 1));
  assert.equal((await tooBig)[0].code, 1009);
  const first = await connect(),
    second = await connect();
  await Promise.all([first.wait(0), second.wait(0)]);
  first.insert(0, 'aΩb');
  await second.wait(1);
  assert.equal(second.doc.text, 'aΩb');
  const offline = await connect();
  await offline.wait(1);
  const beforeDelete = offline.doc.version();
  offline.doc.replace(1, 2, '');
  const deletion = offline.doc.exportUpdate(beforeDelete);
  const promotion = {
    operation_id: 'secret',
    base_revision: 1,
    start_utf16: 1,
    end_utf16: 2,
    is_secret: true,
    label: 'Ω',
  };
  // A deferred constraint fires after the DO stages intent, at COMMIT.
  // Sequence changes survive rollback, proving COMMIT reached the trigger.
  await db.query(`CREATE SEQUENCE attempted_commit;
    CREATE FUNCTION reject_intent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      PERFORM nextval('attempted_commit');
      RAISE EXCEPTION 'reservation rolled back';
    END; $$;
    CREATE CONSTRAINT TRIGGER rollback_intent AFTER INSERT ON action_operations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_intent()`);
  const rolledBack = { ...promotion, operation_id: 'rolled-back' };
  assert.equal((await post(path + '/promote', rolledBack)).status, 503);
  assert.equal((await db.query('SELECT is_called FROM attempted_commit')).rows[0].is_called, true);
  await db.query('DROP TRIGGER rollback_intent ON action_operations');
  await sleep(4000);
  assert.equal((await (await get(path)).json()).revision, 1);
  assert.equal(
    (await db.query("SELECT * FROM action_operations WHERE operation_id='rolled-back'")).rowCount,
    0,
  );
  assert.equal((await db.query("SELECT * FROM sync_log WHERE operation_id='rolled-back'")).rowCount, 0);
  assert.equal((await db.query('SELECT * FROM entity_text_spans')).rowCount, 0);
  assert.equal((await db.query('SELECT * FROM entities')).rowCount, 1);
  assert.equal((await db.query('SELECT * FROM edges')).rowCount, 0);
  // The test schema rejects the final transaction after durable acceptance.
  await db.query(`CREATE FUNCTION pause_projection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'projection paused'; END $$;
    CREATE TRIGGER pause BEFORE INSERT ON text_stream_commits FOR EACH ROW EXECUTE FUNCTION pause_projection()`);
  assert.equal((await post(path + '/promote', promotion)).status, 503);
  const latest = (await db.query('SELECT max(seq) AS seq FROM sync_log')).rows[0].seq;
  for (const as of [owner, reader]) {
    for (const route of [path, '/v2/sync', '/v2/sync?after=1', '/v2/sync?after=' + latest]) {
      const response = await get(route, as);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error, 'projection_pending');
    }
    assert.equal((await post('/v2/actions/text_search', { query: 'Ω' }, as)).status, 503);
    for (const [name, input] of [['text_read', target], ['text_search', { query: 'Ω' }]]) {
      const failure = await as.call(name, input);
      assert.equal(failure.isError, true);
      assert.doesNotMatch(JSON.stringify(failure), /Ω|snapshot_?bytes|anchor_?json|update_?bytes/i);
    }
  }
  await db.query('DROP TRIGGER pause ON text_stream_commits');
  await Promise.all([first.wait(2), second.wait(2)]);
  const rejected = once(offline.socket, 'close', { signal: AbortSignal.timeout(10000) });
  offline.socket.send(deletion);
  assert.equal((await rejected)[0].code, 4009);
  assert.equal((await restricted(await get(path, reader))).plain_text, 'a[REDACTED]b');
  async function committed(route, input) {
    const response = await post(route, input);
    assert.equal(response.status, 200);
    const {
      rows: [{ seq }],
    } = await db.query('SELECT max(seq) AS seq FROM sync_log WHERE operation_id=$1', [input.operation_id]);
    assert.ok(seq);
    assert.equal(response.headers.get('X-Sync-Seq'), String(seq));
    return response.json();
  }
  const receipt = await committed(path + '/promote', promotion);
  assert.deepEqual(onlyText(await owner.call('text_promote', { ...promotion, entity_id })), receipt);
  assert.equal((await db.query('SELECT * FROM entity_text_spans')).rowCount, 1);
  assert.equal((await db.query('SELECT * FROM entities')).rowCount, 2);
  assert.equal((await db.query("SELECT * FROM edges WHERE relation_type='contains_span'")).rowCount, 1);
  assert.equal((await db.query("SELECT * FROM sync_log WHERE operation_id='secret'")).rowCount, 3);
  second.insert(1, 'č');
  await first.wait(3);
  first.insert(3, 'ž');
  await second.wait(4);
  for (const { doc } of [first, second]) {
    assert.equal(doc.text, 'ačΩžb');
    const [span] = doc.project().spans;
    assert.equal(doc.text.slice(span.startUtf16, span.endUtf16), 'Ω');
  }
  const publicOverlap = {
    ...promotion,
    operation_id: 'overlap',
    base_revision: 4,
    is_secret: false,
    start_utf16: 1,
    end_utf16: 4,
  };
  // The test Worker drops the first post-commit delivery. Only an alarm
  // replay of the durable outbox can deliver revision 5 to these peers.
  assert.equal((await post(path + '/promote', publicOverlap)).status, 503);
  assert.equal(
    (await db.query("SELECT * FROM text_stream_commits WHERE operation_id='overlap'")).rowCount,
    1,
  );
  await Promise.all([first.wait(5), second.wait(5)]);
  const overlap = await committed('/v2/actions/text_promote', { ...publicOverlap, entity_id });
  assert.deepEqual(await committed(path + '/promote', publicOverlap), overlap);
  assert.equal((await db.query('SELECT * FROM entity_text_spans')).rowCount, 2);
  assert.equal((await db.query('SELECT * FROM entities')).rowCount, 3);
  assert.equal((await db.query('SELECT * FROM edges')).rowCount, 2);
  assert.equal((await db.query("SELECT * FROM sync_log WHERE operation_id='overlap'")).rowCount, 3);
  const safe = await restricted(await get(path, reader));
  assert.deepEqual(
    safe.spans.map((s) => s.span_id),
    [overlap.span_id],
  );
  assert.ok(!JSON.stringify(safe).includes(receipt.span_id));
  assert.ok(safe.spans.every((s) => s.label === ''));
  assert.equal(safe.plain_text, 'ač[REDACTED]žb');
  assert.deepEqual(await restricted(await get(path + '?streamer_mode=1')), safe);
  assert.deepEqual(await restricted(await post('/v2/actions/text_read', target, reader)), safe);
  assert.deepEqual(onlyText(await reader.call('text_read', target)), safe);
  assert.equal(onlyText(await owner.call('text_read', target)).plain_text, 'ačΩžb');
  for (const query of ['Ω', 'ač']) {
    const results = query === 'Ω' ? [] : [safe];
    assert.deepEqual(onlyText(await reader.call('text_search', { query })), { results });
    assert.deepEqual(await restricted(await post('/v2/actions/text_search', { query }, reader)), { results });
  }
  for (const route of ['/v2/sync', '/v2/sync?after=1']) {
    const page = JSON.stringify(await restricted(await get(route, reader)));
    assert.match(page, /REDACTED/);
    assert.ok(!page.includes(receipt.span_id));
    assert.match(await (await get(route)).text(), /Ω/);
  }
  const patch = { base_revision: 5, operation_id: 'strip', start_utf16: 2, end_utf16: 3, text: '' };
  assert.equal((await post(path + '/patch', patch, writer)).status, 403);
  assert.equal(
    (await post('/v2/text/' + receipt.span_entity_id + '/patch', { ...patch, base_revision: 0 }, writer))
      .status,
    404,
  );

  const hidden = await (
    await post('/v2/actions/entity_create', { operation_id: 'container', is_secret: true })
  ).json();
  const hiddenPath = '/v2/text/' + hidden.entity_id;
  const edit = { operation_id: 'hide', base_revision: 0, start_utf16: 0, end_utf16: 0, text: 'Ω' };
  const patched = await committed(hiddenPath + '/patch', edit);
  assert.deepEqual(
    await committed('/v2/actions/text_patch', { ...edit, entity_id: hidden.entity_id }),
    patched,
  );
  assert.deepEqual(await committed(path + '/promote', promotion), receipt);
  assert.equal((await get(hiddenPath, reader)).status, 404);
  assert.equal((await get(hiddenPath + '?streamer_mode=1')).status, 404);
  assert.equal(
    (await post(hiddenPath + '/patch', { ...edit, base_revision: 1, operation_id: 'overwrite' }, writer))
      .status,
    404,
  );
  assert.deepEqual(onlyText(await reader.call('text_search', { query: 'Ω' })), { results: [] });
  assert.equal(onlyText(await owner.call('text_search', { query: 'Ω' })).results.length, 2);
  await restricted(await get('/v2/sync', reader));
  await restricted(await get('/v2/sync?after=1', reader));
  // Exercise the first successful delivery on both routes, in addition to
  // checking that retries above return the original sequence.
  const covered = await committed('/v2/actions/text_promote', {
    ...promotion,
    ...target,
    operation_id: 'cover',
    base_revision: 5,
    is_secret: false,
    start_utf16: 0,
    end_utf16: 5,
  });
  await committed('/v2/actions/text_patch', {
    ...target,
    ...patch,
    operation_id: 'delete-omega',
    base_revision: 6,
  });
  const removed = await restricted(await get(path, reader));
  assert.equal(removed.plain_text, 'ačžb');
  assert.equal(removed.spans.find((s) => s.span_id === covered.span_id)?.label, '');
  await committed(path + '/promote', { ...promotion, operation_id: 'protect-again', base_revision: 7 });
  await Promise.all([first.wait(8), second.wait(8)]);
  await committed('/v2/actions/entity_update', {
    entity_id: covered.span_entity_id, operation_id: 'hide-cover', base_revision: 1, is_secret: true,
  });
  await Promise.all([first.wait(9), second.wait(9)]);
  assert.equal((await (await get(path, reader)).json()).revision, 9);
  assert.equal((await post(path + '/patch', { ...patch, operation_id: 'old-view', base_revision: 8 }, writer)).status, 409);
  await db.query(
    'CREATE TRIGGER pause_again BEFORE INSERT ON text_stream_commits FOR EACH ROW EXECUTE FUNCTION pause_projection()',
  );
  assert.equal(
    (await post(path + '/patch', { ...patch, operation_id: 'paused', base_revision: 9 })).status,
    503,
  );
  const closed = once(first.socket, 'close', { signal: AbortSignal.timeout(15000) });
  await db.query(
    "UPDATE connection_policies SET scopes=ARRAY['graph:read'] WHERE 'graph:read-secret'=ANY(scopes)",
  );
  assert.equal((await closed)[0].code, 1008);
});
