import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { stageHttpsRelay, startStagingWorker } from './staging-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);

// The connected tests install the app and instrumentation APKs before this fixture runs.
test('Android resumes a private text stage after interruption, later local saves, and process restart', { timeout: 240000 }, async (t) => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const worker = await startStagingWorker(t);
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
  const stagedRows = () => {
    const result = worker.wrangle('d1', 'execute', 'STAGE', '--json', '--command',
      'SELECT session_id, batch_number, request_body FROM staged_text_batches ORDER BY batch_number');
    return JSON.parse(result).flatMap((step) => step.results);
  };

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
  const batches = rows.map((row) => JSON.parse(row.request_body));
  const saves = batches.filter((batch) => batch.final && batch.part !== null).map((batch) => JSON.parse(batch.part));
  const originalUnicode = saves.find((note) => note.id === 'fixture-unicode');
  const updatedUnicode = saves.findLast((note) => note.id === 'fixture-unicode');
  assert.equal(originalUnicode.text, '🌱 e\u0301\n雪');
  assert.equal(updatedUnicode.text, '🌱 e\u0301\n雪!');
  assert.match(updatedUnicode.formatting, /\["u",0,2\]/);
  assert.deepEqual(updatedUnicode.history.slice(0, originalUnicode.history.length), originalUnicode.history);
  assert.ok(saves.some((note) => note.id === 'fixture-legacy' && note.legacy_saved_time && note.history[0].kind === 'baseline'));
  assert.ok(saves.some((note) => note.id === 'fixture-cleared' && note.text === ''));
  assert.equal(saves.filter((note) => note.text === 'New local note while the batch is pending').length, 1);
  assert.ok(batches.some((batch) => batch.noteId === 'fixture-staging-delete' && batch.part === null));
  assert.ok(batches.every((batch) => !['fixture-trash', 'fixture-draft', 'fixture-tone'].includes(batch.noteId)));

  const expectedNotes = retainedNotes(rows);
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
        const actual = retainedNotes(stagedRows());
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
});

function retainedNotes(rows) {
  const notes = new Map();
  let payload = '';
  for (const row of rows) {
    const batch = JSON.parse(row.request_body);
    if (batch.part === null) {
      notes.delete(batch.noteId);
      continue;
    }
    payload += batch.part;
    if (batch.final) {
      notes.set(batch.noteId, JSON.parse(payload));
      payload = '';
    }
  }
  return notes;
}

function stageSql(worker, sql) {
  worker.wrangle('d1', 'execute', 'STAGE', '--command', sql);
}

function literal(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function adb(...args) {
  const { stdout } = await run('adb', ['-s', serial, ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 });
  return stdout;
}
