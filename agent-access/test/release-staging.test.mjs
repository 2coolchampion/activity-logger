import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

const path = '/v1/journal-staging';
const journal = 'release-rehearsal-first-phone';
const rehearsal = { RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal };
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const overlappingId = 'phone-pre-cutover';
const scope = { from: '2026-11-28T00:00:00Z', to: '2026-11-29T00:00:00Z' };

test('release staging stays private until explicit installation-bound confirmation promotes the exact checkpoint',
  { timeout: 300000 }, async (t) => {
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

    await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
    const sql = async (binding, command) => JSON.parse(await worker.wrangleAsync('d1', 'execute', binding, '--json', '--command', command))
      .flatMap(({ results }) => results);
    await sql('RELEASE_SYNC', `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${journal}', 0)`);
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
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `UPDATE release_stage_requests SET approval_expires_at_ms = 0 WHERE id = '${expired.requestId}'`);
    assert.equal((await redeem(expired, expiredApproval)).status, 409);
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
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
      id: overlappingId, text, formatting: '[["b",0,7]]', created_at_ms: timestamp, updated_at_ms: timestamp,
      legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
      history: [{ sequence: 1, group_id: 1, at_ms: timestamp, kind: 'insert', offset_utf16: 0,
        removed: '', inserted: text, gap_ms: 3000 }],
    });
    const batch = { number: 1, sequence: 1, noteId: overlappingId, offset: 0, part: payload, final: true };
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
    const expected = {
      through: 2, sequence: 2, manifest: hash(`staged-text-v1\nnote ${overlappingId} ${hash(payload)}\ndeleted retired-local-id\n`),
    };
    assert.deepEqual(await (await fetchRoute(checkpoint, attempt.credential)).json(), expected);
    assert.equal((await fetchRoute(checkpoint, key())).status, 401);
    const activation = (body) => fetchRoute(session + '/activation', attempt.credential, body);
    const snapshot = () => fetchRoute(session + '/snapshot', attempt.credential);
    assert.deepEqual(await (await activation()).json(), { state: 'staged' });
    assert.equal((await snapshot()).status, 404);
    assert.equal((await fetchRoute(session + '/changes', attempt.credential)).status, 404);
    assert.equal((await activation({})).status, 400);
    assert.equal((await fetchRoute(session + '/activation', attempt.secret, expected)).status, 401);
    assert.equal((await fetchRoute(session + '/snapshot', worker.fixtureKey)).status, 401);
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

    const selected = {
      id: overlappingId, body: 'Selected copy remains in owner cleanup.',
      capture_zone: 'Europe/Zagreb', created_at_ms: timestamp, edited_at_ms: null, legacy_saved_at_ms: null,
    };
    const sharing = worker.origin + '/sharing/notes';
    const ownerHeaders = { Authorization: `Bearer ${worker.ownerCode}` };
    const publish = () => fetch(sharing, { method: 'PUT', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: [selected] }) });
    assert.equal((await publish()).status, 204);
    assert.equal((await legacy.call('get_shared_note', { note_id: selected.id })).structuredContent.note.text, selected.body);

    const encoded = (body) => "'" + body.replaceAll("'", "''") + "'";
    const batchBody = JSON.stringify(batch);
    const first = `WHERE session_id = '${attempt.requestId}' AND batch_number = 1`;
    for (const tampered of [
      null, JSON.stringify({ ...batch, part: JSON.stringify({ ...JSON.parse(payload), text: 'Modified release note' }) }),
      JSON.stringify({ ...batch, noteId: 'substitute', part: JSON.stringify({ ...JSON.parse(payload), id: 'substitute' }) }),
      '{"part":"Ambiguous part",' + batchBody.slice(1),
    ]) {
      await sql('RELEASE_SYNC', tampered ? `UPDATE staged_text_batches SET request_body = ${encoded(tampered)} ${first}`
        : `DELETE FROM staged_text_batches ${first}`);
      const rejected = await activation(expected);
      assert.equal(rejected.status, 409);
      assert.deepEqual(await rejected.json(), { error: 'checkpoint_changed' });
      assert.deepEqual(await (await activation()).json(), { state: 'staged' });
      assert.equal((await snapshot()).status, 404);
      await sql('RELEASE_SYNC', `INSERT INTO staged_text_batches VALUES ('${attempt.requestId}', 1, ${encoded(batchBody)})
        ON CONFLICT (session_id, batch_number) DO UPDATE SET request_body = excluded.request_body`);
    }

    await sql('NOTES', 'DELETE FROM synced_fixture_legacy_state WHERE id = 1');
    const interrupted = await activation(expected);
    assert.equal(interrupted.status, 503);
    assert.deepEqual(await interrupted.json(), { error: 'legacy_fence_unavailable' });
    assert.deepEqual(await (await activation()).json(), { ...expected, state: 'prepared', cursor: null });
    assert.equal((await snapshot()).status, 404);
    assert.equal((await upload({ ...batch, number: 3, sequence: 3 })).status, 401);
    await sql('NOTES', 'INSERT INTO synced_fixture_legacy_state (id, suspended) VALUES (1, 0)');

    await sql('RELEASE_SYNC', `CREATE TRIGGER test_interrupt_release_promotion BEFORE INSERT ON fixture_feed_floor
      BEGIN SELECT RAISE(ABORT, 'release promotion interrupted'); END`);
    assert.equal((await activation(expected)).status, 500);
    assert.deepEqual(await (await activation()).json(), { ...expected, state: 'prepared', cursor: null });
    assert.equal((await snapshot()).status, 404);
    assert.equal((await publish()).status, 403);
    assert.equal((await legacy.call('list_shared_notes', scope)).isError, true);
    await sql('RELEASE_SYNC', 'DROP TRIGGER test_interrupt_release_promotion');

    const [lost, repeat] = await Promise.all([activation(expected), activation(expected)]);
    assert.equal(lost.status, 200);
    await lost.body.cancel();
    assert.equal(repeat.status, 200);
    const active = await repeat.json();
    assert.deepEqual(active, { ...expected, state: 'active', cursor: active.cursor });
    assert.match(active.cursor, /^[a-f0-9-]{36}$/);
    await worker.start(rehearsal);
    assert.deepEqual(await (await activation()).json(), active);
    assert.equal((await activation({ ...expected, manifest: hash('other checkpoint') })).status, 409);
    assert.deepEqual(await (await snapshot()).json(), {
      notes: [{ noteId: overlappingId, revision: 1, text, migration: JSON.parse(payload) }],
      retired: [{ noteId: 'retired-local-id', revision: 1, deleted: true }],
      cursor: active.cursor,
    });
    const changes = await fetchRoute(`${session}/changes?after=${active.cursor}`, attempt.credential);
    assert.equal(changes.status, 200);
    assert.deepEqual(await changes.json(), { changes: [], cursor: active.cursor, more: false });
    const filtered = onlyText(await agent.call('request_synced_notes', { ...scope, time_zone: 'UTC' }));
    const review = await submitApproval(filtered.approval_url, { decision: 'review', code: worker.ownerCode });
    assert.equal(review.status, 200);
    const proof = (await review.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(proof);
    assert.equal((await submitApproval(filtered.approval_url, { decision: 'approve', proof })).status, 200);
    const listing = onlyText(await agent.call('list_synced_notes', { execution_id: filtered.execution_id }));
    assert.deepEqual(listing.notes.map(({ preview }) => preview), [text]);
    const approvedDetails = onlyText(await agent.call('get_synced_notes', {
      execution_id: filtered.execution_id, refs: listing.notes.map(({ ref }) => ref),
    }));
    assert.deepEqual(approvedDetails.notes.map(({ text }) => text), [text]);
    assert.equal((await legacy.call('get_shared_note', { note_id: selected.id })).isError, true);
    assert.equal((await publish()).status, 403);

    await worker.start({ RELEASE_SYNC_STAGING: 'false', RELEASE_SYNC_READS: 'false' });
    assert.equal((await snapshot()).status, 404);
    assert.equal((await legacy.call('list_shared_notes', scope)).isError, true);
    assert.equal((await publish()).status, 403);
    const cleanup = await (await fetch(sharing, { headers: ownerHeaders })).json();
    assert.deepEqual(cleanup.notes.map(({ id }) => id), [selected.id]);
    assert.equal((await fetch(`${sharing}/${selected.id}`, { method: 'DELETE', headers: ownerHeaders })).status, 204);
    assert.deepEqual((await (await fetch(sharing, { headers: ownerHeaders })).json()).notes, []);

    const raceJournal = 'release-rehearsal-race';
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${raceJournal}', 0)`);
    await worker.start({ ...rehearsal, RELEASE_SYNC_JOURNAL: raceJournal });
    assert.equal((await snapshot()).status, 401);
    assert.equal((await activation(expected)).status, 401);
    await assert.rejects(agent.call('list_synced_notes', { execution_id: filtered.execution_id }),
      { name: 'InsufficientScopeError' });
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

    // A valid empty checkpoint seals the installation even though no batch exists.
    const emptyJournal = 'release-rehearsal-empty';
    await sql('RELEASE_SYNC', `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${emptyJournal}', 0)`);
    await worker.start({ ...rehearsal, RELEASE_SYNC_JOURNAL: emptyJournal });
    const emptyAttempt = await start();
    assert.equal((await redeem(emptyAttempt, await approve(emptyAttempt), { journalId: emptyJournal })).status, 200);
    const emptySession = `/sessions/${emptyAttempt.requestId}`;
    const emptyCheckpoint = { through: 0, sequence: 0, manifest: hash('staged-text-v1\n') };
    assert.deepEqual(await (await fetchRoute(emptySession + '/checkpoint?through=0', emptyAttempt.credential)).json(),
      emptyCheckpoint);
    await sql('NOTES', 'DELETE FROM synced_fixture_legacy_state WHERE id = 1');
    const activateEmpty = () => fetchRoute(emptySession + '/activation', emptyAttempt.credential, emptyCheckpoint);
    assert.equal((await activateEmpty()).status, 503);
    assert.equal((await cancel(emptyAttempt)).status, 409);
    assert.deepEqual(await (await fetchRoute(emptySession + '/activation', emptyAttempt.credential)).json(),
      { ...emptyCheckpoint, state: 'prepared', cursor: null });
    await sql('NOTES', 'INSERT INTO synced_fixture_legacy_state (id, suspended) VALUES (1, 1)');
    const emptyActive = await (await activateEmpty()).json();
    assert.equal(emptyActive.state, 'active');
    assert.equal((await cancel(emptyAttempt)).status, 409);
    assert.deepEqual(await (await fetchRoute(emptySession + '/snapshot', emptyAttempt.credential)).json(),
      { notes: [], retired: [], cursor: emptyActive.cursor });
  });

test('release staging accepts configured production HTTPS origin and rejects non-loopback HTTP',
  { timeout: 120000 }, async (t) => {
    const productionOrigin = 'https://activity-logger-agent-access.franvidicek.workers.dev';
    const insecureOrigin = 'http://activity-logger-agent-access.franvidicek.workers.dev';
    const prodJournal = 'primary-journal';
    const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc', 'test/fixtures/release-origin-worker.ts');
    await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${prodJournal}', 0)`);
    await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: prodJournal });

    const startAt = (requestOrigin, publicOrigin) => fetch(worker.origin + path + '/start', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key()}`,
        'Content-Type': 'application/json',
        'X-Test-Origin': requestOrigin,
        'X-Test-Public-Origin': publicOrigin,
      },
      body: JSON.stringify({ installationId: randomUUID() }),
    });

    // Non-loopback plaintext HTTP is rejected even when PUBLIC_ORIGIN matches.
    assert.equal((await startAt(insecureOrigin, insecureOrigin)).status, 404);
    // Mismatched PUBLIC_ORIGIN is rejected even over HTTPS.
    assert.equal((await startAt(productionOrigin, 'https://other.workers.dev')).status, 404);
    // Matching production HTTPS origin with RELEASE_SYNC_STAGING=true is accepted.
    const started = await startAt(productionOrigin, productionOrigin);
    assert.equal(started.status, 200);
    const body = await started.json();
    assert.equal(body.journalId, prodJournal);
    assert.equal(body.signInUrl, `${productionOrigin}${path}/browser/${body.requestId}`);
  });
