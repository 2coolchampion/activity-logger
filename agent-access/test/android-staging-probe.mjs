import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { stageHttpsRelay, startStagingWorker } from './staging-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);

// The connected tests install the app and instrumentation APKs before this fixture runs.
async function startAndroidStage(t) {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const worker = await startStagingWorker(t, { activation: true });
  const relay = await stageHttpsRelay(t, worker);
  const reversePort = `tcp:${new URL(relay.origin).port}`;
  await adb('reverse', reversePort, reversePort);
  t.after(() => adb('reverse', '--remove', reversePort));
  const pids = new Set();
  async function phase(name) {
    await adb('shell', 'am', 'force-stop', app);
    const output = await adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'migration_phase', name,
      '-e', 'fixture_origin', relay.origin, '-e', 'fixture_key', worker.stageKey,
      '-e', 'fixture_cert', relay.cert.toString('base64'), `${app}.test/${app}.RestoreProbeInstrumentation`);
    assert.match(output, /INSTRUMENTATION_STATUS_CODE: 0\b/, output);
    assert.doesNotMatch(output, /INSTRUMENTATION_STATUS_CODE: -\d/);
    const pid = output.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
    assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
    pids.add(pid);
    t.diagnostic(`${name} passed (Android PID ${pid})`);
  }
  return { worker, relay, phase };
}

test('Android activates and rolls back the verified journal across lost replies and process restarts', { timeout: 420000 }, async (t) => {
  const { worker, relay, phase } = await startAndroidStage(t);
  const stagedRows = () => stageResults(worker,
    'SELECT session_id, batch_number, request_body FROM staged_text_batches ORDER BY batch_number');
  relay.interruptBatches('before-commit');
  await phase('stage-interrupt-before-commit');
  const requestsBeforeCommit = relay.requests.length;
  assert.ok(requestsBeforeCommit > 0);
  assert.deepEqual(stagedRows(), []);
  const first = relay.requests[0];
  assert.ok(relay.requests.every((attempt) => attempt.body === first.body && attempt.status === undefined));

  relay.interruptBatches('after-commit');
  await phase('stage-lost-reply-and-edit');
  assert.ok(relay.requests.length > requestsBeforeCommit);
  assert.ok(relay.requests.slice(requestsBeforeCommit).every((attempt) => attempt.body === first.body && attempt.status === 200));
  const [unacknowledged, unexpected] = stagedRows();
  assert.equal(unexpected, undefined);
  assert.equal(unacknowledged.request_body, first.body);
  assert.equal(unacknowledged.batch_number, 1);
  t.diagnostic('The private Worker committed one immutable batch while Android kept its acknowledgement pending and saved later edits.');

  await adb('shell', 'cmd', 'connectivity', 'airplane-mode', 'enable');
  await adb('shell', 'svc', 'wifi', 'disable');
  await adb('shell', 'svc', 'data', 'disable');
  try {
    await phase('stage-reopen-offline');
  } finally {
    await adb('shell', 'cmd', 'connectivity', 'airplane-mode', 'disable');
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'enable');
  }

  const requestsBeforeResume = relay.requests.length;
  relay.interruptBatches(undefined);
  await phase('stage-resume-and-verify');
  assert.equal(relay.requests[requestsBeforeResume].body, first.body);
  const rows = stagedRows();
  assert.equal(rows[0].request_body, first.body);
  assert.ok(rows.every((row, i) => row.session_id === unacknowledged.session_id && row.batch_number === i + 1));
  const events = stagedEvents(rows);
  const snapshot = events.slice(0, 4);
  assert.deepEqual(snapshot.map(({ id }) => id), ['fixture-cleared', 'fixture-legacy', 'fixture-staging-delete', 'fixture-unicode']);
  const originalUnicode = snapshot[3].note;
  assert.equal(originalUnicode.text, '🌱 e\u0301\n雪');
  assert.equal(snapshot[0].note.text, '');
  assert.equal(snapshot[1].note.legacy_saved_time, true);
  assert.equal(snapshot[1].note.history[0].kind, 'baseline');
  const later = events.slice(4);
  const [deletion, textEdit, formatEdit, newNote] = later;
  assert.equal(later.length, 4, 'each later saved change is staged exactly once');
  assert.deepEqual(deletion, { id: 'fixture-staging-delete', note: null });
  assert.equal(textEdit.id, originalUnicode.id);
  assert.equal(textEdit.note.text, '🌱 e\u0301\n雪!');
  assert.doesNotMatch(textEdit.note.formatting, /\["u",0,2\]/);
  assert.deepEqual(textEdit.note.history.slice(0, originalUnicode.history.length), originalUnicode.history);
  assert.equal(textEdit.note.history.at(-1).inserted, '!');
  assert.equal(formatEdit.id, originalUnicode.id);
  assert.match(formatEdit.note.formatting, /\["u",0,2\]/);
  assert.deepEqual({ ...formatEdit.note, formatting: textEdit.note.formatting }, textEdit.note);
  assert.equal(newNote.note.text, 'New local note while the batch is pending');
  assert.ok(events.every(({ id }) => !['fixture-trash', 'fixture-draft', 'fixture-tone'].includes(id)));
  t.diagnostic('Staging retained the initial checkpoint, then applied the offline deletion, text edit, format-only save, and new note once in order.');

  const expectedNotes = retainedNotes(events);
  for (const breakage of ['missing', 'altered', 'extra']) {
    // A later edit restores the Unicode note's expected ID, so replacing its earlier version adds only an extra ID.
    const target = breakage === 'extra' ? rows.find((row) => JSON.parse(row.request_body).noteId === 'fixture-unicode') : rows[0];
    const original = JSON.parse(target.request_body);
    if (breakage === 'missing') {
      stageSql(worker, `DELETE FROM staged_text_batches WHERE batch_number = ${target.batch_number}`);
    } else {
      const note = JSON.parse(original.part);
      if (breakage === 'altered') note.text = 'Different private text';
      else note.id = 'unexpected-note';
      const changed = JSON.stringify({ ...original, noteId: note.id, part: JSON.stringify(note) });
      stageSql(worker, `UPDATE staged_text_batches SET request_body = ${literal(changed)} WHERE batch_number = ${target.batch_number}`);
      if (breakage === 'extra') {
        const actual = retainedNotes(stagedEvents(stagedRows()));
        assert.deepEqual([...actual.keys()].sort(), [...expectedNotes.keys(), 'unexpected-note'].sort());
        for (const [id, payload] of expectedNotes) assert.deepEqual(actual.get(id), payload);
      }
    }
    await phase('stage-reject-changed-data');
    stageSql(worker, `INSERT INTO staged_text_batches (session_id,batch_number,request_body)
      VALUES (${literal(target.session_id)},${target.batch_number},${literal(target.request_body)})
      ON CONFLICT (session_id,batch_number) DO UPDATE SET request_body=excluded.request_body`);
    t.diagnostic(`Android rejected the ${breakage} data and kept the latest local work after restart.`);
  }

  const session = unacknowledged.session_id;
  const sessionUrl = worker.origin + '/v1/staging-fixture/' + session;
  const ordinary = (path) => fetch(worker.origin + '/v1/fixture' + path,
    { headers: { Authorization: `Bearer ${worker.otherKey}` } });
  const result = () => fetch(sessionUrl + '/activation', {
    headers: { Authorization: `Bearer ${worker.stageKey}` },
  }).then((response) => response.json());
  const health = () => ordinary('/snapshot').then((response) => response.status);

  await phase('stage-resume-and-verify');
  const altered = rows.findLast((row) => JSON.parse(row.request_body).noteId === 'fixture-unicode');
  const alteredBatch = JSON.parse(altered.request_body);
  const substituted = { ...alteredBatch, part: JSON.stringify({ ...JSON.parse(alteredBatch.part), text: 'Substituted after verification' }) };
  stageSql(worker, `UPDATE staged_text_batches SET request_body = ${literal(JSON.stringify(substituted))}
    WHERE batch_number = ${altered.batch_number}`);
  await phase('stage-activation-reject');
  assert.equal(relay.activationRequests.filter(({ method }) => method === 'POST').length, 1, 'Cancel must send no activation');
  assert.equal(relay.activationRequests.at(-2).status, 409);
  assert.deepEqual(await result(), { state: 'staged' });
  assert.equal(await health(), 404);
  stageSql(worker, `UPDATE staged_text_batches SET request_body = ${literal(altered.request_body)}
    WHERE batch_number = ${altered.batch_number}`);
  await phase('stage-resume-and-verify');
  t.diagnostic('A changed stage blocked confirmed activation, and Android kept the local editor and all fixture notes available.');

  relay.interruptActivation('after-commit', { holdStatus: true });
  await phase('stage-activation-lost');
  const accepted = await result();
  assert.equal(accepted.state, 'active');
  assert.ok(accepted.cursor && accepted.manifest);
  assert.ok(relay.activationRequests.some(({ method, status }) => method === 'POST' && status === 200));
  const activatedSnapshot = await (await ordinary('/snapshot')).json();
  assert.equal(activatedSnapshot.cursor, accepted.cursor);
  assert.deepEqual(new Map(activatedSnapshot.notes.map(({ noteId, migration }) => [noteId, migration])), expectedNotes);
  assert.deepEqual(activatedSnapshot.retired, [{ noteId: 'fixture-staging-delete', revision: 1, deleted: true }]);
  assert.equal(relay.liveRequests.length, 0, 'Unconfirmed Android activation must queue later saves locally');
  const attemptedConfirmations = relay.activationRequests.filter(({ method }) => method === 'POST').length;
  await phase('stage-activation-reopen-pending');
  assert.equal(relay.activationRequests.filter(({ method }) => method === 'POST').length, attemptedConfirmations);
  assert.equal(relay.liveRequests.length, 0);
  t.diagnostic('The confirmed snapshot was accepted once while a fresh Android process stayed pending with a later local edit.');

  relay.interruptStatus(undefined);
  relay.interruptLive('after-commit');
  await phase('stage-activation-reconcile');
  assert.equal(relay.activationRequests.filter(({ method }) => method === 'POST').length, attemptedConfirmations);
  assert.ok(relay.activationRequests.some(({ method, status }) => method === 'GET' && status === 200));
  const applied = await (await ordinary(`/changes?after=${accepted.cursor}`)).json();
  assert.ok(relay.liveRequests.length > 0 && relay.liveRequests.every(({ status }) => status === 200));
  assert.equal(applied.changes.length, 1);
  const [following] = applied.changes;
  assert.equal(following.noteId, originalUnicode.id);
  assert.equal(following.revision, 2);
  assert.equal(following.text, formatEdit.note.text + ' queued across activation');
  assert.deepEqual(following.migration.history.slice(0, -1), formatEdit.note.history);
  assert.equal(following.migration.history.at(-1).inserted, ' queued across activation');
  assert.equal(following.migration.created_at_ms, originalUnicode.created_at_ms);
  assert.equal(following.migration.zone_id_at_capture, originalUnicode.zone_id_at_capture);
  assert.equal(following.migration.formatting, formatEdit.note.formatting);

  // Keep the relay broken when this process starts, then restore it while the same journal is open.
  const interrupted = relay.liveRequests.length;
  await Promise.all([
    phase('stage-activation-drain'),
    (async () => {
      try {
        for (let attempt = 0; relay.liveRequests.length === interrupted && attempt < 160; attempt++) await delay(100);
        assert.ok(relay.liveRequests.length > interrupted, 'The same open process must first encounter the interrupted network');
      } finally {
        relay.interruptLive(undefined);
      }
    })(),
  ]);
  assert.ok(relay.liveRequests.length > interrupted + 1 &&
    relay.liveRequests.every(({ body }) => body === relay.liveRequests[0].body));
  assert.deepEqual(await (await ordinary(`/changes?after=${accepted.cursor}`)).json(), applied);
  assert.deepEqual(await (await ordinary(`/changes?after=${applied.cursor}`)).json(),
    { cursor: applied.cursor, changes: [], more: false });
  t.diagnostic('Android reconciled by status before syncing and drained after reconnect while the journal remained open. The second fixture client saw one later accepted revision after the activation cursor despite the lost save reply and restart.');

  await phase('stage-rollback-recovery');
  const liveBeforeRollback = relay.liveRequests.length;
  relay.interruptLive('after-commit');
  relay.interruptFinish('rollback', 'after-commit');
  await phase('stage-rollback-lost');
  const rollbackBatch = relay.liveRequests[liveBeforeRollback].body;
  const rollbackWrites = relay.liveRequests.length;
  assert.equal(JSON.parse(rollbackBatch).noteId, originalUnicode.id);
  assert.equal(relay.finishRequests.filter(({ path, status }) => path.endsWith('/rollback') && status === 200).length, 1);
  const readFinish = () => fetch(sessionUrl + '/finish', {
    headers: { Authorization: `Bearer ${worker.stageKey}` },
  }).then((response) => response.json());
  const finished = await readFinish();
  assert.equal(finished.state, 'rolled_back');
  assert.equal(finished.through, JSON.parse(rollbackBatch).number);
  assert.notEqual(finished.cursor, applied.cursor);
  await phase('stage-rollback-pending-reopen');
  assert.equal(relay.liveRequests.length, rollbackWrites);
  assert.equal(relay.finishRequests.filter(({ path }) => path.endsWith('/reconcile')).length, 0);
  relay.interruptFinishStatus(undefined);
  await phase('stage-rollback-complete');
  assert.equal(relay.liveRequests.length, rollbackWrites);
  assert.equal(relay.finishRequests.filter(({ path }) => path.endsWith('/rollback')).length, 1);
  const reconciled = relay.finishRequests.filter(({ path }) => path.endsWith('/reconcile'));
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].status, 200);
  assert.deepEqual(JSON.parse(reconciled[0].body), {
    number: finished.through, digest: createHash('sha256').update(rollbackBatch).digest('hex'),
  });
  assert.equal(await health(), 404);
  assert.deepEqual(stageResults(worker, `SELECT count(*) AS count, max(result_text) AS text FROM operations
    WHERE note_id = ${literal(originalUnicode.id)} AND result_revision = 3`),
  [{ count: 1, text: 'Sent while rollback was still open' }]);
  assert.deepEqual(await readFinish(), finished);
  t.diagnostic('Android kept the newest local save and recovery text across a lost rollback reply and a second restart. It confirmed the in-flight operation by digest with no further live writes, retained the accepted copy, and listed both Drive generations.');
});

test('Android resumes a pause, confirms cancellation, and fences a live write before it commits', { timeout: 300000 }, async (t) => {
  const { worker, relay, phase } = await startAndroidStage(t);
  relay.interruptBatches('before-commit');
  await phase('stage-interrupt-before-commit');
  const attempts = relay.requests.length;
  await phase('stage-pause-and-edit');
  await phase('stage-reopen-paused');
  assert.equal(relay.requests.length, attempts);
  relay.interruptBatches(undefined);
  await phase('stage-resume-paused');
  assert.equal(relay.requests[attempts].body, relay.requests[0].body);
  const session = relay.requests[0].path.split('/').at(-2);
  assert.ok(session);
  const separate = randomUUID();
  const stage = (id, path, body) => fetch(`${worker.origin}/v1/staging-fixture/${id}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${worker.stageKey}` },
    body,
  });
  assert.equal((await stage(separate, 'batches', relay.requests[0].body)).status, 200);
  assert.equal((await stage(separate, 'checkpoint?through=1')).status, 200);
  relay.interruptFinish('cancel', 'after-commit');
  await phase('stage-cancel-lost');
  assert.deepEqual(await (await stage(session, 'finish')).json(), { state: 'cancelled' });
  await phase('stage-cancel-pending-reopen');
  relay.interruptFinishStatus(undefined);
  await phase('stage-cancel-complete');
  assert.equal(relay.finishRequests.filter(({ path }) => path.endsWith('/cancel')).length, 1);
  assert.deepEqual(stageResults(worker, 'SELECT session_id, batch_number FROM staged_text_batches'),
    [{ session_id: separate, batch_number: 1 }]);
  assert.equal((await stage(separate, 'checkpoint?through=1')).status, 200);
  assert.equal((await stage(session, 'checkpoint?through=1')).status, 409);
  t.diagnostic('Android kept a paused outbox and resumed the same batch, then confirmed a lost cancellation reply after restart. Local saves, Drive choices, and the separate stage survived.');

  await phase('stage-new-activation-after-cancel');
  const stageAfterCancel = relay.requests.at(-1).path.split('/').at(-2);
  assert.notEqual(stageAfterCancel, session);
  assert.notEqual(stageAfterCancel, separate);
  const gate = relay.holdLiveBeforeCommit();
  const cuttingOff = phase('stage-rollback-fences-uncommitted');
  let held;
  try {
    held = await Promise.race([
      gate.entered,
      cuttingOff.then(() => { assert.fail('The rollback phase never sent its held write'); }),
    ]);
    for (let attempt = 0; attempt < 65 &&
      !relay.finishRequests.some(({ path, status }) => path.endsWith('/rollback') && status === 200); attempt++) {
      await delay(50);
    }
    assert.ok(relay.finishRequests.some(({ path, status }) => path.endsWith('/rollback') && status === 200));
    assert.equal(held.status, undefined, 'The server fence must commit before releasing the held write');
  } finally {
    gate.release();
  }
  await cuttingOff;
  assert.equal(held.status, 409);
  const retained = await (await stage(stageAfterCancel, 'finish')).json();
  assert.equal(retained.state, 'rolled_back');
  assert.equal(retained.through, JSON.parse(held.body).number - 1);
  assert.deepEqual(stageResults(worker, `SELECT count(*) AS count FROM operations
    WHERE incoming_text = 'Saved while the fixture held an uncommitted write'`), [{ count: 0 }]);
  assert.equal(relay.finishRequests.filter(({ path, status }) => path.endsWith('/reconcile') && status === 200).length, 1);
  t.diagnostic('Rollback fenced cloud access before a held live request reached the worker. Android verified and kept that save locally without adding an accepted revision.');
});

function stagedEvents(rows) {
  const events = [];
  let payload = '';
  for (const row of rows) {
    const batch = JSON.parse(row.request_body);
    assert.equal(batch.sequence, events.length + 1);
    assert.equal(batch.offset, payload.length);
    payload += batch.part ?? '';
    if (batch.final) {
      events.push({ id: batch.noteId, note: batch.part === null ? null : JSON.parse(payload) });
      payload = '';
    }
  }
  assert.equal(payload, '', 'the final event must be complete');
  return events;
}

function retainedNotes(events) {
  const notes = new Map();
  for (const { id, note } of events) {
    if (note === null) notes.delete(id);
    else notes.set(id, note);
  }
  return notes;
}

function stageSql(worker, sql) {
  worker.wrangle('d1', 'execute', 'STAGE', '--command', sql);
}

function stageResults(worker, sql) {
  const result = worker.wrangle('d1', 'execute', 'STAGE', '--json', '--command', sql);
  return JSON.parse(result).flatMap((step) => step.results);
}

function literal(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function adb(...args) {
  const { stdout } = await run('adb', ['-s', serial, ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 });
  return stdout;
}
