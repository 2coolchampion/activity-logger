import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

const path = '/v1/journal-staging';
const journal = 'release-rehearsal-staged';
const rehearsal = { RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal };
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const scope = { from: '2026-11-28T00:00:00Z', to: '2026-11-29T00:00:00Z' };

test('release staging requires explicit installation-bound consent and stays out of normal and agent reads',
  { timeout: 90000 }, async (t) => {
    const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
    const fetchRoute = (route, bearer, body) => fetch(worker.origin + path + route, {
      method: body === undefined ? 'GET' : 'POST', headers: {
        Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json',
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const start = () => {
      const attempt = { secret: key(), installationId: randomUUID(), credential: key() };
      return fetchRoute('/start', attempt.secret, { installationId: attempt.installationId })
        .then(async (response) => {
          assert.equal(response.status, 200);
          return { ...attempt, ...await response.json() };
        });
    };
    const approve = async (attempt, code = worker.ownerCode) => {
      const response = await fetch(attempt.signInUrl, { method: 'POST', headers: {
        Origin: worker.origin, 'Content-Type': 'application/x-www-form-urlencoded',
      }, body: new URLSearchParams({ code }) });
      if (!response.ok) return response.status;
      const callback = (await response.text()).match(/href="(io\.github\.twocoolchampion\.activitylogger\.staging:[^"]+)"/)?.[1];
      assert.ok(callback);
      const url = new URL(callback.replace('&amp;', '&'));
      assert.equal(url.searchParams.get('requestId'), attempt.requestId);
      return url.searchParams.get('approval');
    };
    const redeem = (attempt, approval, overrides = {}) => fetchRoute(`/requests/${attempt.requestId}/redeem`, attempt.secret, {
      installationId: attempt.installationId, journalId: journal, credential: attempt.credential, approval, ...overrides,
    });

    worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
    await worker.start();
    assert.equal((await fetchRoute('/start', key(), { installationId: randomUUID() })).status, 404);
    await worker.start(rehearsal);
    const abandoned = await start();
    assert.equal(await approve(abandoned, key()), 401);
    const cancelledApproval = await approve(abandoned);
    const cancel = (attempt) => fetchRoute(`/requests/${attempt.requestId}/cancel`, attempt.secret,
      { installationId: attempt.installationId });
    assert.equal((await cancel({ ...abandoned, installationId: randomUUID() })).status, 409);
    assert.equal((await cancel(abandoned)).status, 200); // Lose the cancellation receipt.
    assert.deepEqual(await (await cancel(abandoned)).json(), { canceled: true });
    assert.equal((await redeem(abandoned, cancelledApproval)).status, 409);

    const expired = await start();
    const expiredApproval = await approve(expired);
    worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
      `UPDATE release_stage_requests SET approval_expires_at_ms = 0 WHERE id = '${expired.requestId}'`);
    assert.equal((await redeem(expired, expiredApproval)).status, 409);
    worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
      `UPDATE release_stage_requests SET expires_at_ms = 0 WHERE id = '${expired.requestId}'`);
    assert.deepEqual(await (await cancel(expired)).json(), { canceled: true });

    const unused = await start();
    const unusedApproval = await approve(unused);
    assert.equal((await redeem(unused, unusedApproval)).status, 200);
    assert.deepEqual(await (await cancel(unused)).json(), { canceled: true });
    assert.deepEqual(await (await cancel(unused)).json(), { canceled: true });
    assert.equal((await redeem(unused, unusedApproval)).status, 409);
    assert.equal((await fetchRoute(`/sessions/${unused.requestId}`, unused.credential)).status, 401);

    const attempt = await start();
    const approval = await approve(attempt);
    const session = `/sessions/${attempt.requestId}`;
    assert.equal((await fetchRoute(session, attempt.credential)).status, 401);
    assert.equal((await redeem(attempt, approval, { installationId: randomUUID() })).status, 409);
    assert.equal((await redeem(attempt, approval, { journalId: 'another-rehearsal-journal' })).status, 400);
    assert.equal((await redeem(attempt, approval)).status, 200);
    assert.equal((await redeem(attempt, approval)).status, 409);
    assert.deepEqual(await (await fetchRoute(session, attempt.credential)).json(), {
      protocol: 'staged-text-v1', journalId: journal, sessionId: attempt.requestId,
    });
    assert.equal((await fetchRoute(session, attempt.secret)).status, 401);
    assert.equal((await fetchRoute(`/sessions/${randomUUID()}`, attempt.credential)).status, 401);

    const text = 'Private text from the regular journal. 🌱';
    const timestamp = Date.parse('2026-11-28T16:30:00Z');
    const payload = JSON.stringify({
      id: 'release-note', text, formatting: '[["b",0,7]]', created_at_ms: timestamp, updated_at_ms: timestamp,
      legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
      history: [{ sequence: 1, group_id: 1, at_ms: timestamp, kind: 'insert', offset_utf16: 0,
        removed: '', inserted: text, gap_ms: 3000 }],
    });
    const batch = { number: 1, sequence: 1, noteId: 'release-note', offset: 0, part: payload, final: true };
    const upload = (body) => fetchRoute(session + '/batches', attempt.credential, body);
    assert.equal((await upload({ ...batch, number: 2 })).status, 409);
    assert.equal((await upload(batch)).status, 200); // Discard the receipt and repeat the same immutable bytes.
    const consumed = await cancel(attempt);
    assert.equal(consumed.status, 409);
    assert.deepEqual(await consumed.json(), { error: 'enrollment_already_recorded' });
    await worker.start(rehearsal);
    assert.deepEqual(await (await upload(batch)).json(), { acknowledged: 1 });
    assert.equal((await upload({ ...batch, part: payload + ' ' })).status, 409);
    assert.equal((await upload({ number: 2, sequence: 2, noteId: 'retired-local-id', offset: 0, part: null, final: true })).status, 200);
    const checkpoint = session + '/checkpoint?through=2';
    assert.deepEqual(await (await fetchRoute(checkpoint, attempt.credential)).json(), {
      through: 2, sequence: 2, manifest: hash(`staged-text-v1\nnote release-note ${hash(payload)}\ndeleted retired-local-id\n`),
    });
    assert.equal((await fetchRoute(checkpoint, key())).status, 401);
    assert.equal((await fetchRoute(session + '/activation', attempt.credential, {})).status, 404);
    for (const route of ['/v1/fixture/snapshot', '/v1/staging-fixture', '/v1/replacement/snapshot']) {
      assert.equal((await fetch(worker.origin + route, { headers: { Authorization: `Bearer ${attempt.credential}` } })).status, 404);
    }

    const registration = await registerClient(worker.origin);
    const legacy = await authorize(t, worker, registration, 'notes:read');
    assert.deepEqual((await legacy.call('list_shared_notes', scope)).structuredContent.notes.map(({ id }) => id),
      ['sample-b', 'sample-a', 'sample-start']);
    const agent = await authorize(t, worker, registration, 'notes:synced-query');
    const query = onlyText(await agent.call('request_synced_notes', { ...scope, time_zone: 'UTC' }));
    assert.equal(query.status, 'pending');
    const withheld = await submitApproval(query.approval_url, { decision: 'review', code: worker.ownerCode });
    assert.equal(withheld.status, 409);
    assert.doesNotMatch(await withheld.text(), /Private text/);
    const denied = await agent.call('list_synced_notes', { execution_id: query.execution_id });
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied.content), /Private text|count/);

    const raceJournal = 'release-rehearsal-race';
    worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${raceJournal}', 0)`);
    await worker.start({ ...rehearsal, RELEASE_SYNC_JOURNAL: raceJournal });
    const competing = await start();
    assert.equal((await redeem(competing, await approve(competing), { journalId: raceJournal })).status, 200);
    const [cancellation, firstBatch] = await Promise.all([
      cancel(competing), fetchRoute(`/sessions/${competing.requestId}/batches`, competing.credential, batch),
    ]);
    if (cancellation.status === 200) {
      assert.ok([401, 409].includes(firstBatch.status));
      assert.equal((await fetchRoute(`/sessions/${competing.requestId}`, competing.credential)).status, 401);
    } else {
      assert.equal(firstBatch.status, 200);
      assert.equal(cancellation.status, 409);
      assert.deepEqual(await cancellation.json(), { error: 'enrollment_already_recorded' });
      assert.equal((await fetchRoute(`/sessions/${competing.requestId}`, competing.credential)).status, 200);
    }
  });
