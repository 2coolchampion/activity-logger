import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { stageHttpsRelay, startStagingWorker } from './staging-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const created = 1_764_000_000_000;
const dateZone = 'Pacific/Auckland';
const old = '🌱 e\u0301\n雪';
const late = old + ' after snapshot';
const formatted = 'fixture-unicode';
const cleared = 'fixture-cleared';
const retired = 'fixture-staging-delete';

test('Android joins the accepted checkpoint, inspects older Drive copies, and deliberately recovers a note', { timeout: 240000 }, async t => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const worker = await startStagingWorker(t, { activation: true });
  const session = randomUUID();
  const stageAddress = `/v1/staging-fixture/${session}`;
  const stage = async (action, body) => {
    const response = await fetch(worker.origin + stageAddress + '/' + action, {
      method: 'POST',
      headers: { Authorization: `Bearer ${worker.stageKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const read = async (path) => {
    const response = await fetch(worker.origin + '/v1/fixture' + path, {
      headers: { Authorization: `Bearer ${worker.otherKey}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const edit = (sequence, group, time, kind, offset, removed, inserted) => ({
    sequence, group_id: group, at_ms: created + time, kind, offset_utf16: offset, removed, inserted, gap_ms: 3000,
  });
  const first = {
    id: formatted, text: old, formatting: '[["b",0,2],["i",3,5]]', created_at_ms: created,
    updated_at_ms: created + 500, legacy_saved_time: false, zone_id_at_capture: dateZone,
    history: [edit(1, 1, 250, 'insert', 0, '', '🌱 e\u0301\n'), edit(2, 1, 500, 'insert', 6, '', '雪')],
  };
  const empty = {
    ...first, id: cleared, text: '', formatting: '',
    history: [edit(1, 1, 250, 'insert', 0, '', 'Clear me'), edit(2, 2, 500, 'delete', 0, 'Clear me', '')],
  };
  const newer = {
    ...first, text: late, updated_at_ms: created + 750,
    history: [...first.history, edit(3, 1, 750, 'insert', old.length, '', ' after snapshot')],
  };
  async function send(action, number, id, part) {
    const result = await stage(action, { number, sequence: number, noteId: id, offset: 0, part, final: true });
    assert.equal(result.acknowledged, number);
  }
  const firstPart = JSON.stringify(first);
  const emptyPart = JSON.stringify(empty);
  await send('batches', 1, formatted, firstPart);
  await send('batches', 2, cleared, emptyPart);
  await send('batches', 3, retired, null);
  const manifest = digest(`staged-text-v1\nnote ${cleared} ${digest(emptyPart)}\ndeleted ${retired}\nnote ${formatted} ${digest(firstPart)}\n`);
  const activated = await stage('activation', { through: 3, sequence: 3, manifest });
  assert.equal(activated.state, 'active');
  let inserted = false;
  const relay = await stageHttpsRelay(t, worker, { afterSnapshot: async () => {
    assert.equal(inserted, false, 'The Android join reads one consistent snapshot');
    await send('live-batches', 4, formatted, JSON.stringify(newer));
    inserted = true;
  } });
  const port = `tcp:${new URL(relay.origin).port}`;
  await adb('reverse', port, port);
  t.after(() => adb('reverse', '--remove', port));
  const pids = new Set();
  async function phase(name, expectedCursor) {
    await adb('shell', 'am', 'force-stop', app);
    const output = await adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'drive_recovery_phase', name,
      '-e', 'fixture_origin', relay.origin, '-e', 'fixture_key', worker.otherKey,
      '-e', 'fixture_cursor', expectedCursor, '-e', 'fixture_cert', relay.cert.toString('base64'),
      `${app}.test/${app}.RestoreProbeInstrumentation`);
    assert.match(output, /INSTRUMENTATION_STATUS_CODE: 0\b/, output);
    assert.doesNotMatch(output, /INSTRUMENTATION_STATUS_CODE: -\d/);
    const pid = output.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
    assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
    pids.add(pid);
    t.diagnostic(`${name} passed in Android process ${pid}`);
  }

  await phase('join-and-inspect', activated.cursor);
  assert.equal(inserted, true);
  assert.deepEqual(relay.fixtureRequests.map(({ method, path, status }) => [method, path, status]), [
    ['GET', '/v1/fixture/snapshot', 200],
    ['GET', `/v1/fixture/changes?after=${activated.cursor}`, 200],
  ]);
  const page = await read(`/changes?after=${activated.cursor}`);
  assert.deepEqual(page.changes.map(({ noteId, text }) => [noteId, text]), [[formatted, late]]);
  assert.notEqual(page.cursor, activated.cursor);
  await phase('reopen-and-copy', page.cursor);
  assert.equal(relay.fixtureRequests.length, 2, 'Offline inspection and copy leave the accepted feed alone');
  const snapshot = await read('/snapshot');
  assert.deepEqual(snapshot.retired.map(({ noteId }) => noteId), [retired]);
  assert.deepEqual(snapshot.notes.map(({ noteId }) => noteId).sort(), [cleared, formatted]);
  assert.equal(snapshot.cursor, page.cursor);
  t.diagnostic('The matched snapshot and later feed revision survived restart. A retired and a pre-sync purged ID stayed outside the accepted journal while deliberate copy saved a new local note.');
});

async function adb(...args) {
  const result = await run('adb', ['-s', serial, ...args], { timeout: 160000, maxBuffer: 1024 * 1024 });
  return result.stdout;
}
