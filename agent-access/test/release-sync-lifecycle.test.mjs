import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';

const journal = 'release-rehearsal-lifecycle';
const path = '/v1/journal-staging';
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

async function rehearsal(t) {
  const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
  await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
    `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${journal}', 0)`);
  await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal });

  function request(route, bearer, body) {
    return fetch(worker.origin + path + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  async function enroll() {
    const installationId = randomUUID();
    const secret = key();
    const credential = key();
    const started = await request('/start', secret, { installationId });
    assert.equal(started.status, 200);
    const { requestId, signInUrl } = await started.json();
    const approved = await fetch(signInUrl, { method: 'POST', headers: {
      Origin: worker.origin, 'Content-Type': 'application/x-www-form-urlencoded',
    }, body: new URLSearchParams({ code: worker.ownerCode }) });
    assert.equal(approved.status, 200);
    const callback = (await approved.text()).match(/href="(io\.github\.twocoolchampion\.activitylogger\.staging:[^"]+)"/)?.[1];
    assert.ok(callback);
    const approval = new URL(callback.replace('&amp;', '&')).searchParams.get('approval');
    const redeemed = await request(`/requests/${requestId}/redeem`, secret, { installationId, journalId: journal, credential, approval });
    assert.equal(redeemed.status, 200);
    return {
      sessionId: requestId,
      route: (name, body, bearer = credential) => request(`/sessions/${requestId}/${name}`, bearer, body),
    };
  }

  return { enroll, worker };
}

function payload(noteId, text) {
  return {
    id: noteId, text, formatting: '[["b",0,4]]', created_at_ms: 1000, updated_at_ms: 5000,
    legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
    history: [{ sequence: 1, group_id: 1, at_ms: 1000, kind: 'baseline', offset_utf16: 0,
      removed: '', inserted: text, gap_ms: null }],
  };
}

function batch(number, sequence, noteId, part, final = true, offset = 0) {
  return { number, sequence, noteId, offset, part, final };
}

async function reply(response, expected) {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
}

test('release sync confirms cancellation, ongoing changes and return to local',
  { timeout: 120000 }, async (t) => {
    const { enroll, worker } = await rehearsal(t);
    await t.test('cancelling private staging permits a fresh rehearsal', async () => {
      const old = await enroll();
      const staged = batch(1, 1, 'release-note', JSON.stringify(payload('release-note', 'Private text')));
      const ambiguous = String.raw`{"seque\u006ece":2,${JSON.stringify(staged).slice(1)}`;
      const refused = await old.route('batches', ambiguous);
      assert.equal(refused.status, 400);
      assert.deepEqual(await refused.json(), { error: 'invalid_batch' });
      await reply(await old.route('batches', staged), { acknowledged: 1 });
      assert.equal((await old.route('cancel', {}, key())).status, 401);
      await reply(await old.route('finish'), { state: 'open' });

      assert.equal((await old.route('cancel', {})).status, 200); // Simulate a lost cancellation reply.
      await reply(await old.route('finish'), { state: 'cancelled' });
      await reply(await old.route('cancel', {}), { state: 'cancelled' });
      assert.equal((await old.route('finish', undefined, key())).status, 401);
      assert.ok([401, 409].includes((await old.route('batches', staged)).status));

      const fresh = await enroll();
      assert.notEqual(fresh.sessionId, old.sessionId);
      await reply(await fresh.route('finish'), { state: 'open' });
      await reply(await fresh.route('batches', staged), { acknowledged: 1 });
      await reply(await old.route('finish'), { state: 'cancelled' });
      await reply(await fresh.route('cancel', {}), { state: 'cancelled' });
    });

    await t.test('ongoing sync preserves exact receipts and fences writes on return to local', async () => {
      const { route, sessionId } = await enroll();
      const id = 'release-note';
      const retired = 'retired-local-id';
      await reply(await route('batches', batch(1, 1, id, JSON.stringify(payload(id, 'Staged text')))), { acknowledged: 1 });
      await reply(await route('batches', batch(2, 2, retired, null)), { acknowledged: 2 });
      const checkpointResponse = await route('checkpoint?through=2');
      assert.equal(checkpointResponse.status, 200);
      const checkpoint = await checkpointResponse.json();
      const updated = payload(id, 'Saved after activation 🌱');
      const body = JSON.stringify(updated);
      const first = batch(3, 3, id, body.slice(0, 60), false);
      const second = batch(4, 3, id, body.slice(60), true, 60);
      assert.equal((await route('live-batches', first)).status, 409);

      const activated = await route('activation', checkpoint);
      const activation = await activated.json();
      assert.equal(activated.status, 200, JSON.stringify(activation));
      assert.equal(activation.state, 'active');
      assert.equal((await route('cancel', {})).status, 409);
      assert.equal((await route('live-batches', first, key())).status, 401);
      await reply(await route('live-batches', first), { acknowledged: 3 });
      assert.equal((await route('live-batches', { ...second, offset: 61 })).status, 409);
      assert.equal((await route('live-batches', second)).status, 200); // Simulate a lost committed reply.
      await reply(await route('live-batches', second), { acknowledged: 4 });
      assert.equal((await route('live-batches', { ...second, part: second.part + ' ' })).status, 409);
      const stale = batch(5, 4, retired, JSON.stringify(payload(retired, 'Stale content')));
      const staleBody = JSON.stringify(stale, null, 2).replace('"sequence": 4', '"sequence": 4e0');
      const ambiguous = '{"sequence":3,' + staleBody.slice(1);
      const refused = await route('live-batches', ambiguous);
      assert.equal(refused.status, 400);
      assert.deepEqual(await refused.json(), { error: 'invalid_batch' });
      await reply(await route('live-batches', staleBody), { acknowledged: 5, deletedRevision: 1 });
      await reply(await route('live-batches', staleBody), { acknowledged: 5, deletedRevision: 1 });

      const snapshot = await route('snapshot').then((response) => response.json());
      assert.deepEqual(snapshot.notes.map(({ noteId, text, migration }) => ({ noteId, text, migration })), [
        { noteId: id, text: updated.text, migration: updated },
      ]);
      assert.deepEqual(snapshot.retired.map(({ noteId }) => noteId), [retired]);
      assert.notEqual(snapshot.cursor, activation.cursor);
      const changesRoute = `changes?after=${activation.cursor}`;
      const changes = await route(changesRoute).then((response) => response.json());
      assert.deepEqual(changes, { changes: snapshot.notes, cursor: snapshot.cursor, more: false });
      const competing = batch(6, 5, 'competing-note', JSON.stringify(payload('competing-note', 'Competing write')));
      const [write, rolledBack] = await Promise.all([route('live-batches', competing), route('rollback', {})]);
      assert.ok([200, 409].includes(write.status));
      assert.equal(rolledBack.status, 200);
      const receipt = await rolledBack.json();
      assert.equal(receipt.state, 'rolled_back');
      assert.equal(receipt.through, write.ok ? 6 : 5);
      if (write.ok) assert.notEqual(receipt.cursor, snapshot.cursor);
      else assert.equal(receipt.cursor, snapshot.cursor);

      await reply(await route('finish'), receipt);
      await reply(await route('rollback', {}), receipt);
      assert.equal((await route('snapshot')).ok, false);
      assert.equal((await route(changesRoute)).ok, false);
      assert.equal((await route('live-batches', second)).status, 409);
      const reconcile = (item, body = JSON.stringify(item)) =>
        route('reconcile', { number: item.number, digest: hash(body) });
      await reply(await reconcile(second), { acknowledged: 4 });
      await reply(await reconcile(stale, staleBody), { acknowledged: 5, deletedRevision: 1 });
      await reply(await reconcile(competing), write.ok ? { acknowledged: 6 } : { committed: false });
      assert.equal((await reconcile({ ...second, part: second.part + ' ' })).status, 409);
      assert.equal((await route('reconcile', { number: 4, digest: hash(JSON.stringify(second)) }, key())).status, 401);
      await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
        `DELETE FROM operations WHERE journal = '${journal}' AND operation_id = '${sessionId}:4'`);
      const missingOutcome = await reconcile(stale, staleBody);
      assert.equal(missingOutcome.status, 409);
      assert.deepEqual(await missingOutcome.json(), { error: 'unexpected_batch' });

      // A removed original phone receives 401 device_removed on live-batches and finish/reconcile routes.
      await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
        `UPDATE migration_fixture_activation SET original_phone_removed_at_ms = 1000 WHERE session_id = '${sessionId}'`);
      for (const response of [
        await route('live-batches', second),
        await route('finish'),
        await reconcile(second),
      ]) {
        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: 'device_removed' });
      }
    });
  });
