import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startFixtureWorker } from './fixture-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;

// Run after connectedDebugAndroidTest has installed the app and instrumentation APKs.
test('Android note editor, process restart, and recovery against a disposable HTTPS fixture', async (t) => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const fixture = await startFixtureWorker(t);
  const port = `tcp:${new URL(fixture.origin).port}`;
  adb('reverse', port, port);
  t.after(() => adb('reverse', '--remove', port));
  const pids = new Set();
  function phase(name) {
    adb('shell', 'am', 'force-stop', app);
    const output = adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'fixture_phase', name,
      '-e', 'fixture_origin', fixture.origin, '-e', 'fixture_key', fixture.key.a,
      '-e', 'fixture_cert', fixture.cert.toString('base64'), `${app}.test/${app}.RestoreProbeInstrumentation`);
    assert.match(output, /INSTRUMENTATION_STATUS_CODE: 0\b/, output);
    assert.doesNotMatch(output, /INSTRUMENTATION_STATUS_CODE: -\d/);
    const pid = output.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
    assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
    pids.add(pid);
    t.diagnostic(`${name} passed (Android PID ${pid})`);
  }
  const feed = async () => (await fixture.request('b', '/changes')).body.changes;
  const read = async (id) => (await fixture.request('b', `/notes/${id}`)).body;

  phase('configure');
  fixture.androidOffline(true);
  phase('create');
  assert.deepEqual(await feed(), []);
  fixture.androidOffline(false);
  phase('initial-sync');
  fixture.androidOffline(true);
  const first = (await feed())[0];
  assert.deepEqual(await read(first.noteId), { noteId: first.noteId, revision: 1, text: 'Walked 5 minutes.' });
  phase('offline-edit');
  assert.deepEqual(await read(first.noteId), first);

  fixture.androidOffline(false);
  phase('drop-reply');
  const second = { noteId: first.noteId, revision: 2, text: 'Walked 10 minutes.' };
  assert.deepEqual(await read(first.noteId), second);
  assert.deepEqual(await feed(), [first, second]);
  t.diagnostic('B read revision 2 and its single feed entry before retry');
  const offlineCopyB = await read(first.noteId);
  phase('retry');
  assert.deepEqual(await feed(), [first, second]);

  const operationB = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: offlineCopyB.noteId,
    baseRevision: offlineCopyB.revision, text: 'Walked 15 minutes.' };
  const winning = (await fixture.request('b', '/operations', { method: 'POST', body: operationB })).body.note;
  assert.deepEqual(winning, { noteId: first.noteId, revision: 3, text: 'Walked 15 minutes.' });
  phase('overlap');
  fixture.androidOffline(true);
  phase('recover');
  assert.deepEqual(await read(first.noteId), winning);
  assert.deepEqual(await feed(), [first, second, winning]);
  fixture.androidOffline(false);
  phase('page-first');
  phase('page-resume');
});

function adb(...args) {
  const result = spawnSync('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(result.status, 0, `ADB ${args[0]} failed: ${result.stderr ?? ''}`);
  return result.stdout;
}
