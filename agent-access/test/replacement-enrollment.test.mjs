import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startStagingWorker } from './staging-worker.mjs';
import { deviceAction } from './device-management-forms.mjs';

const prefix = '/v1/replacement';
const journalId = 'synthetic-walk';
const randomKey = () => randomBytes(32).toString('hex');
const digest = (text) => createHash('sha256').update(text).digest('hex');
const date = Date.parse('2026-12-01T10:00:00Z');

function fixtureNote(id, text) {
  return {
    id, text, formatting: '[]', created_at_ms: date, updated_at_ms: date,
    legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
    history: [{ sequence: 1, group_id: 1, at_ms: date, kind: 'baseline', offset_utf16: 0,
      removed: '', inserted: text, gap_ms: null }],
  };
}

function batch(number, id, note, extra = {}) {
  return { number, sequence: number, noteId: id, offset: 0, part: note === null ? null : JSON.stringify(note), final: true, ...extra };
}

function api(worker, path, key, body, reviewProof, conflictReceipts = false) {
  return fetch(worker.origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(reviewProof ? { 'X-Replacement-Review-Proof': reviewProof } : {}),
      ...(conflictReceipts ? { 'X-Migration-Conflict-Receipts': '1' } : {}),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function reply(response, status = 200) {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body);
}

async function activate(worker) {
  const session = randomUUID();
  const path = `/v1/staging-fixture/${session}`;
  const old = (route, body, conflictReceipts) => api(worker, path + route, worker.stageKey, body, undefined, conflictReceipts);
  const note = fixtureNote('fixture-river', 'Walked 25 minutes along the river. 🌱');
  const seed = batch(1, note.id, note);
  await reply(await old('/batches', seed));
  await reply(await old('/activation', {
    through: 1, sequence: 1,
    manifest: digest(`staged-text-v1\nnote ${note.id} ${digest(seed.part)}\n`),
  }));
  return { old, note, session };
}

async function start(worker, installationId = randomUUID()) {
  const attempt = randomKey();
  const pending = await reply(await api(worker, prefix + '/start', attempt, { installationId }));
  const path = `${prefix}/requests/${pending.requestId}`;
  return {
    ...pending, attempt, installationId,
    review: (proof) => api(worker, `${path}/review?installationId=${installationId}`, attempt, undefined, proof),
    confirm: (proof, body = {}) => api(worker, path + '/confirm', attempt, { installationId, journalId, ...body }, proof),
    redeem: (approval, credential, body = {}) => api(worker, path + '/redeem', attempt,
      { installationId, journalId, approval, credential, ...body }),
    cancel: () => api(worker, path + '/cancel', attempt, { installationId }),
  };
}

function browserSubmit(worker, signInUrl, code) {
  return fetch(signInUrl, { method: 'POST', headers: { Origin: worker.origin }, body: new URLSearchParams({ code }) });
}

async function signIn(worker, pending) {
  const response = await browserSubmit(worker, pending.signInUrl, worker.ownerCode);
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const href = html.match(/href="(io\.github\.twocoolchampion\.activitylogger\.enrollment:\/\/callback[^" ]+)"/)?.[1];
  assert.ok(href, html);
  const callback = new URL(href.replaceAll('&amp;', '&').replaceAll('&#38;', '&'));
  assert.equal(callback.searchParams.get('requestId'), pending.requestId);
  const proof = callback.searchParams.get('reviewProof');
  assert.match(proof, /^[a-f0-9]{64}$/);
  return proof;
}

test('browser sign-in returns to the requesting installation for journal review and explicit confirmation', { timeout: 60000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true });
  await activate(worker);
  const pending = await start(worker);
  assert.equal(new URL(pending.signInUrl).origin, worker.origin);
  const signInPage = await fetch(pending.signInUrl);
  assert.equal(signInPage.status, 200);
  assert.match(await signInPage.text(), /name="code"/);
  assert.equal((await browserSubmit(worker, pending.signInUrl, randomKey())).status, 401);
  assert.deepEqual(await reply(await pending.review(), 409), { error: 'sign_in_required' });
  const proof = await signIn(worker, pending);
  assert.deepEqual(await reply(await pending.confirm(), 409), { error: 'sign_in_required' });
  const review = await reply(await pending.review(proof));
  assert.deepEqual(review, {
    journalId, journalName: 'Synthetic walk journal', latestAcceptedChangeAtMs: review.latestAcceptedChangeAtMs,
    oldPhoneEnrolled: true,
  });
  assert.ok(Math.abs(Date.now() - review.latestAcceptedChangeAtMs) < 60_000);
  const credential = randomKey();
  await reply(await api(worker, prefix + '/journal', credential), 401);
  const { approval, expiresAtMs } = await reply(await pending.confirm(proof));
  assert.match(approval, /^[a-f0-9]{64}$/);
  assert.ok(expiresAtMs > Date.now() && expiresAtMs <= Date.now() + 300_000);
  const enrolled = { journalId, installationId: pending.installationId };
  assert.deepEqual(await reply(await pending.redeem(approval, credential)), enrolled);
  assert.deepEqual(await reply(await api(worker, prefix + '/journal', credential)), enrolled);
});

test('enrolled snapshot authenticates the exact bytes and catches writes accepted after its checkpoint', { timeout: 60000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true });
  const { old, note } = await activate(worker);
  const pending = await start(worker);
  const proof = await signIn(worker, pending);
  const { approval } = await reply(await pending.confirm(proof));
  const credential = randomKey();
  await reply(await pending.redeem(approval, credential));
  const enrolled = (path, body) => api(worker, prefix + path, credential, body);
  await reply(await api(worker, prefix + '/snapshot', worker.stageKey), 401);
  await reply(await api(worker, prefix + '/snapshot', worker.fixtureKey), 401);
  await reply(await api(worker, '/v1/fixture/snapshot', credential), 401);
  const envelope = await reply(await enrolled('/snapshot'));
  assert.equal(envelope.digest, digest(envelope.payload));
  const snapshot = JSON.parse(envelope.payload);
  assert.deepEqual(snapshot, { journalId, notes: [
    { migration: note, noteId: note.id, revision: 1, text: note.text },
  ], retired: [], cursor: snapshot.cursor });

  const bike = fixtureNote('fixture-bike', 'Picked up bike lights');
  await reply(await old('/live-batches', batch(2, bike.id, bike)));
  const pump = fixtureNote('fixture-pump', 'Adjusted the rear brake');
  await reply(await old('/live-batches', batch(3, pump.id, pump)));
  const first = await reply(await enrolled(`/changes?after=${snapshot.cursor}&limit=1`));
  assert.deepEqual(first, { changes: [{ migration: bike, noteId: bike.id, revision: 1, text: bike.text }], cursor: first.cursor, more: true });
  const second = await reply(await enrolled(`/changes?after=${first.cursor}&limit=1`));
  assert.deepEqual(second, { changes: [{ migration: pump, noteId: pump.id, revision: 1, text: pump.text }], cursor: second.cursor, more: false });
  assert.deepEqual(await reply(await enrolled(`/changes?after=${second.cursor}`)), { changes: [], cursor: second.cursor, more: false });

  const pendingAtRollback = await start(worker);
  const rollbackProof = await signIn(worker, pendingAtRollback);
  const outstanding = await reply(await pendingAtRollback.confirm(rollbackProof));
  assert.equal((await reply(await old('/rollback', {}))).state, 'rolled_back');
  await reply(await pendingAtRollback.redeem(outstanding.approval, randomKey()), 409);
  await reply(await api(worker, prefix + '/start', randomKey(), { installationId: randomUUID() }), 404);
  await reply(await enrolled('/journal'), 401);
  await reply(await enrolled('/snapshot'), 401);
  await reply(await enrolled(`/changes?after=${second.cursor}`), 401);
  await reply(await enrolled('/live-batches', batch(1, note.id, note, { baseRevision: 1 })), 401);
});

async function enroll(worker) {
  const pending = await start(worker);
  const proof = await signIn(worker, pending);
  const { approval } = await reply(await pending.confirm(proof));
  const credential = randomKey();
  await reply(await pending.redeem(approval, credential));
  return (path, body) => api(worker, prefix + path, credential, body);
}

const devicePath = `${prefix}/devices`;

function deviceForm(worker, form, origin = worker.origin) {
  return fetch(worker.origin + devicePath, { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(form) });
}

test('owner explicitly removes the original phone before or after a replacement joins', { timeout: 120_000 }, async (t) => {
  for (const joinFirst of [true, false]) {
    await t.test(joinFirst ? 'sync its queued note first' : 'remove it before completing the replacement join', async (t) => {
      const worker = await startStagingWorker(t, { activation: true });
      const { old, session } = await activate(worker);
      const enrollment = await start(worker);
      const signInProof = await signIn(worker, enrollment);
      const credential = randomKey();
      const enrollReplacement = async () => {
        const { approval } = await reply(await enrollment.confirm(signInProof));
        await reply(await enrollment.redeem(approval, credential));
      };
      const joined = (route, body) => api(worker, prefix + route, credential, body);
      if (joinFirst) await enrollReplacement();
      const initial = await reply(await old('/snapshot'));
      const bike = fixtureNote('fixture-bike', 'Picked up bike lights');
      const queued = batch(2, bike.id, bike);
      if (joinFirst) {
        await reply(await old('/live-batches', queued));
        const caughtUp = await reply(await joined(`/changes?after=${initial.cursor}`));
        assert.deepEqual(caughtUp.changes, [{ noteId: bike.id, revision: 1, text: bike.text, migration: bike }]);
      }

      const signInPage = await fetch(worker.origin + devicePath);
      assert.equal(signInPage.status, 200);
      assert.doesNotMatch(await signInPage.text(), /Original phone|Confirm removal/);
      assert.equal((await deviceForm(worker, { action: 'list', code: randomKey() })).status, 403);
      const listed = await deviceForm(worker, { action: 'list', code: worker.ownerCode });
      assert.equal(listed.status, 200);
      const list = await listed.text();
      const review = deviceAction(list, 'review', `original:${session}`);
      assert.equal((await deviceForm(worker, { ...review, action: 'remove' })).status, 403);
      const confirmPage = await deviceForm(worker, review);
      assert.equal(confirmPage.status, 200);
      const confirmation = await confirmPage.text();
      assert.match(confirmation, /Remove Original phone/);
      assert.match(confirmation, /Notes saved on this phone stay/);
      await reply(await old('/snapshot'));
      const remove = deviceAction(confirmation, 'remove', `original:${session}`);
      assert.equal((await deviceForm(worker, remove, 'https://other.example')).status, 403);
      assert.equal((await deviceForm(worker, { ...remove, device: `enrolled:${enrollment.installationId}` })).status, 403);
      const removed = await deviceForm(worker, remove);
      assert.equal(removed.status, 200);
      assert.match(await removed.text(), /Original phone was removed/);

      for (const route of ['/snapshot', `/changes?after=${initial.cursor}`, '/activation']) {
        assert.deepEqual(await reply(await old(route), 401), { error: 'device_removed' });
      }
      assert.deepEqual(await reply(await old('/live-batches', queued), 401), { error: 'device_removed' });
      assert.deepEqual(await reply(await old('/rollback', {}), 401), { error: 'device_removed' });
      assert.deepEqual(await reply(await api(worker, '/v1/staging-fixture', worker.stageKey), 401), { error: 'device_removed' });
      if (!joinFirst) {
        assert.equal((await reply(await enrollment.review(signInProof))).oldPhoneEnrolled, false);
        await enrollReplacement();
      }
      await reply(await joined('/journal'));
      const accepted = JSON.parse((await reply(await joined('/snapshot'))).payload);
      assert.equal(accepted.notes.some(({ noteId }) => noteId === bike.id), joinFirst);
      const replacementNote = fixtureNote('fixture-brake', 'Adjusted the rear brake.');
      assert.deepEqual(await reply(await joined('/live-batches', batch(1, replacementNote.id, replacementNote, { baseRevision: null }))),
        { acknowledged: 1, acceptedRevision: 1 });
      assert.deepEqual((await reply(await joined(`/changes?after=${accepted.cursor}`))).changes,
        [{ noteId: replacementNote.id, revision: 1, text: replacementNote.text, migration: replacementNote }]);
    });
  }
});

test('removing an enrolled installation preserves its journal history and prevents another credential for it', { timeout: 60_000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true });
  const { old } = await activate(worker);
  const pending = await start(worker);
  const proof = await signIn(worker, pending);
  const { approval } = await reply(await pending.confirm(proof));
  const credential = randomKey();
  await reply(await pending.redeem(approval, credential));
  const renewal = await start(worker, pending.installationId);
  const renewalProof = await signIn(worker, renewal);
  await reply(await renewal.review(renewalProof));
  const phone = (path, body) => api(worker, prefix + path, credential, body);
  const another = await enroll(worker);
  const note = fixtureNote('fixture-existing-write', 'Rode home.');
  const committed = batch(1, note.id, note, { baseRevision: null });
  await reply(await phone('/live-batches', committed));
  const snapshot = JSON.parse((await reply(await phone('/snapshot'))).payload);
  const listed = await deviceForm(worker, { action: 'list', code: worker.ownerCode });
  const device = `enrolled:${pending.installationId}`;
  const review = await deviceForm(worker, deviceAction(await listed.text(), 'review', device));
  const remove = deviceAction(await review.text(), 'remove', device);
  assert.equal((await deviceForm(worker, remove)).status, 200);
  assert.equal((await deviceForm(worker, remove)).status, 409);
  for (const path of ['/journal', '/snapshot', `/changes?after=${snapshot.cursor}`]) {
    assert.deepEqual(await reply(await phone(path), 401), { error: 'device_removed' });
  }
  assert.deepEqual(await reply(await phone('/live-batches', committed), 401), { error: 'device_removed' });
  assert.deepEqual(await reply(await api(worker, prefix + '/start', randomKey(), { installationId: pending.installationId }), 404),
    { error: 'journal_unavailable' });
  assert.equal((await fetch(renewal.signInUrl)).status, 409);
  assert.equal((await browserSubmit(worker, renewal.signInUrl, worker.ownerCode)).status, 409);
  assert.deepEqual(await reply(await renewal.review(renewalProof), 409), { error: 'request_unavailable' });
  assert.deepEqual(await reply(await renewal.confirm(renewalProof), 409), { error: 'request_unavailable' });
  await reply(await pending.redeem(approval, randomKey()), 409);
  assert.deepEqual(JSON.parse((await reply(await another('/snapshot'))).payload), snapshot);
  assert.deepEqual(await reply(await old('/snapshot')), { notes: snapshot.notes, cursor: snapshot.cursor, retired: snapshot.retired });
});

test('removal withholds a delayed snapshot and fences private stage cleanup at commit', { timeout: 90_000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true, entrypoint: 'test/fixtures/staging-activation-race.ts' });
  const sibling = randomUUID();
  const siblingPath = `/v1/staging-fixture/${sibling}`;
  const note = fixtureNote('fixture-sibling', 'Packed a rain jacket.');
  await reply(await api(worker, siblingPath + '/batches', worker.stageKey, batch(1, note.id, note)));
  const { session } = await activate(worker);
  worker.wrangle('d1', 'execute', 'STAGE', '--command',
    'CREATE TABLE test_activation_delay (mode TEXT PRIMARY KEY, released INTEGER NOT NULL)');
  const headers = (mode) => ({ Authorization: `Bearer ${worker.stageKey}`, 'X-Test-Delay': mode });
  const pending = [fetch(worker.origin + siblingPath + '/cancel', { method: 'POST', headers: headers('cancel') }),
    fetch(worker.origin + `/v1/staging-fixture/${session}/snapshot`, { headers: headers('fragments') })];
  try {
    await Promise.all(['cancel', 'fragments'].map(async (mode) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await fetch(worker.origin + `/test/stage-delay/${mode}`)).ok) return;
        await delay(100);
      }
      assert.fail(`Missing the ${mode} boundary`);
    }));
    const listed = await deviceForm(worker, { action: 'list', code: worker.ownerCode });
    const device = `original:${session}`;
    const review = await deviceForm(worker, deviceAction(await listed.text(), 'review', device));
    assert.equal((await deviceForm(worker, deviceAction(await review.text(), 'remove', device))).status, 200);
  } finally {
    worker.wrangle('d1', 'execute', 'STAGE', '--command', 'UPDATE test_activation_delay SET released = 1');
  }
  for (const response of await Promise.all(pending)) {
    assert.deepEqual(await reply(response, 401), { error: 'device_removed' });
  }
  const sql = (command) => JSON.parse(worker.wrangle('d1', 'execute', 'STAGE', '--json', '--command', command))
    .flatMap((step) => step.results);
  assert.deepEqual(sql(`SELECT batch_number FROM staged_text_batches WHERE session_id = '${sibling}'`), [{ batch_number: 1 }]);
  assert.deepEqual(sql(`SELECT state FROM migration_fixture_finishes WHERE session_id = '${sibling}'`), []);
});

test('enrolled writes preserve replay, protect competing revisions and leave the old phone connected', { timeout: 60000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true });
  const { old, note } = await activate(worker);
  const first = await enroll(worker);
  const second = await enroll(worker);
  const snapshot = JSON.parse((await reply(await first('/snapshot'))).payload);
  const candidate = fixtureNote(note.id, 'Walked 30 minutes along the river.');
  const incoming = batch(1, note.id, candidate, { baseRevision: 1 });
  const other = batch(1, note.id, fixtureNote(note.id, 'Walked 45 minutes along the river.'), { baseRevision: 1 });
  const [a, b] = await Promise.all([first('/live-batches', incoming).then((response) => reply(response)),
    second('/live-batches', other).then((response) => reply(response))]);
  assert.deepEqual([a, b].sort((x, y) => Number('acceptedRevision' in y) - Number('acceptedRevision' in x)),
    [{ acknowledged: 1, acceptedRevision: 2 }, { acknowledged: 1, conflictRevision: 2 }]);
  assert.deepEqual(await reply(await first('/live-batches', incoming)), a);
  assert.deepEqual(await reply(await second('/live-batches', other)), b);
  assert.deepEqual(await reply(await second('/live-batches', { ...other, part: other.part + ' ' }), 409),
    { error: 'different_retry' });
  const after = await reply(await first(`/changes?after=${snapshot.cursor}`));
  const winner = JSON.parse(('acceptedRevision' in a ? incoming : other).part);
  assert.deepEqual(after.changes, [{ noteId: note.id, revision: 2, migration: winner, text: winner.text }]);

  const bike = fixtureNote('fixture-bike', 'Picked up bike lights');
  const beforeStale = batch(2, bike.id, bike);
  assert.deepEqual(await reply(await old('/live-batches', beforeStale)), { acknowledged: 2 });
  const stale = batch(3, note.id, fixtureNote(note.id, 'Walked 10 minutes along the river.'));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await reply(await old('/live-batches', stale, true)), { acknowledged: 3, conflictRevision: 2 });
  }
  assert.deepEqual(await reply(await old('/live-batches', stale), 409), { error: 'live_conflict' });
  assert.deepEqual(await reply(await old('/live-batches', beforeStale)), { acknowledged: 2 });
  const chain = fixtureNote('fixture-chain', 'Oiled the bike chain.');
  assert.deepEqual(await reply(await old('/live-batches', batch(4, chain.id, chain), true)), { acknowledged: 4 });
  const oldWrite = await reply(await first(`/changes?after=${after.cursor}`));
  assert.deepEqual(oldWrite.changes, [
    { noteId: bike.id, revision: 1, migration: bike, text: bike.text },
    { noteId: chain.id, revision: 1, migration: chain, text: chain.text },
  ]);

  const replacementWrite = fixtureNote('fixture-pump', 'Adjusted the rear brake.');
  const payload = JSON.stringify(replacementWrite);
  const opening = batch(2, replacementWrite.id, null, { baseRevision: null, part: payload.slice(0, 100), final: false });
  assert.deepEqual(await reply(await first('/live-batches', opening)), { acknowledged: 2 });
  const ending = batch(3, replacementWrite.id, null, { sequence: 2, baseRevision: null,
    offset: 100, part: payload.slice(100) });
  assert.deepEqual(await reply(await first('/live-batches', { ...ending, baseRevision: 1 }), 409), { error: 'unexpected_batch' });
  assert.deepEqual(await reply(await first('/live-batches', ending)), { acknowledged: 3, acceptedRevision: 1 });
  const deletion = batch(4, replacementWrite.id, null, { sequence: 3, baseRevision: 1 });
  assert.deepEqual(await reply(await first('/live-batches', deletion)), { acknowledged: 4, acceptedRevision: 2 });
  const retired = batch(5, replacementWrite.id, replacementWrite, { sequence: 4, baseRevision: 1 });
  assert.deepEqual(await reply(await first('/live-batches', retired)), { acknowledged: 5, deletedRevision: 2 });
  const joinedWrites = await reply(await first(`/changes?after=${oldWrite.cursor}`));
  assert.deepEqual(joinedWrites.changes, [
    { noteId: replacementWrite.id, revision: 1, migration: replacementWrite, text: replacementWrite.text },
    { noteId: replacementWrite.id, revision: 2, deleted: true },
  ]);

  assert.equal((await reply(await old('/rollback', {}))).state, 'rolled_back');
  const receipt = { number: stale.number, digest: digest(JSON.stringify(stale)) };
  assert.deepEqual(await reply(await old('/reconcile', receipt, true)), { acknowledged: 3, conflictRevision: 2 });
  assert.deepEqual(await reply(await old('/reconcile', receipt)), { committed: false });
});

test('requires an active journal and rejects canceled, expired, wrong-installation and replayed approvals', { timeout: 120000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true });
  const startBody = { installationId: randomUUID() };
  assert.deepEqual(await reply(await api(worker, prefix + '/start', randomKey(), startBody), 404), { error: 'journal_unavailable' });
  const path = `/v1/staging-fixture/${randomUUID()}`;
  const activateEmpty = await reply(await api(worker, path + '/activation', worker.stageKey, {
    through: 0, sequence: 0, manifest: digest('staged-text-v1\n'),
  }));
  assert.equal(activateEmpty.state, 'active');

  const canceled = await start(worker);
  const cancelProof = await signIn(worker, canceled);
  const cancelApproval = await reply(await canceled.confirm(cancelProof));
  await reply(await canceled.cancel());
  const canceledCredential = randomKey();
  await reply(await canceled.redeem(cancelApproval.approval, canceledCredential), 409);
  await reply(await api(worker, prefix + '/journal', canceledCredential), 401);

  const expired = await start(worker);
  const expiredProof = await signIn(worker, expired);
  const expiredApproval = await reply(await expired.confirm(expiredProof));
  // Start the request while the approval is valid and hold back most of its
  // body until the persisted deadline passes.
  worker.wrangle('d1', 'execute', 'STAGE', '--command',
    `UPDATE replacement_requests SET approval_expires_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) + 3000
      WHERE id = '${expired.requestId}'`);
  const expiredCredential = randomKey();
  const redeem = JSON.stringify({ installationId: expired.installationId, journalId,
    approval: expiredApproval.approval, credential: expiredCredential });
  const expiredResponse = await fetch(worker.origin + `${prefix}/requests/${expired.requestId}/redeem`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${expired.attempt}`, 'Content-Type': 'application/json' },
    body: new ReadableStream({
      async start(stream) {
        stream.enqueue(Buffer.from(redeem.slice(0, 1)));
        await delay(3500);
        stream.enqueue(Buffer.from(redeem.slice(1)));
        stream.close();
      },
    }),
    duplex: 'half',
  });
  assert.deepEqual(await reply(expiredResponse, 409), { error: 'invalid_approval' });
  await reply(await api(worker, prefix + '/journal', expiredCredential), 401);

  const pending = await start(worker);
  const proof = await signIn(worker, pending);
  const review = await reply(await pending.review(proof));
  assert.equal(review.latestAcceptedChangeAtMs, null);
  const { approval } = await reply(await pending.confirm(proof));
  const different = await start(worker);
  const rejectedCredential = randomKey();
  await reply(await pending.redeem(approval, rejectedCredential, { installationId: different.installationId }), 409);
  await reply(await different.redeem(approval, rejectedCredential), 409);
  await reply(await api(worker, prefix + '/journal', rejectedCredential), 401);
  const credential = randomKey();
  const enrolled = (route, body) => api(worker, prefix + route, credential, body);
  await reply(await pending.redeem(approval, credential));
  assert.deepEqual(await reply(await pending.redeem(approval, credential), 409), { error: 'invalid_approval' });
  await reply(await pending.redeem(approval, rejectedCredential), 409);
  await reply(await api(worker, prefix + '/journal', rejectedCredential), 401);
  const empty = JSON.parse((await reply(await enrolled('/snapshot'))).payload);
  assert.deepEqual(empty, { journalId, notes: [], retired: [], cursor: activateEmpty.cursor });
  const note = fixtureNote('fixture-first', 'Walked 25 minutes along the river.');
  await reply(await api(worker, path + '/live-batches', worker.stageKey, batch(1, note.id, note)));
  const page = await reply(await enrolled(`/changes?after=${empty.cursor}`));
  assert.deepEqual(page.changes, [{ noteId: note.id, revision: 1, text: note.text, migration: note }]);
});
