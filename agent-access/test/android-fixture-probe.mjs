import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startFixtureWorker } from './fixture-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);

// Run after connectedDebugAndroidTest has installed the app and instrumentation APKs.
test('Android note editor, process restart, and recovery against a disposable HTTPS fixture', async (t) => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const fixture = await startFixtureWorker(t);
  const port = `tcp:${new URL(fixture.origin).port}`;
  await adb('reverse', port, port);
  t.after(() => adb('reverse', '--remove', port));
  const pids = new Set();
  async function phase(name) {
    await adb('shell', 'am', 'force-stop', app);
    const output = await adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'fixture_phase', name,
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

  await phase('configure');
  fixture.androidOffline(true);
  await phase('create');
  assert.deepEqual(await feed(), []);
  fixture.androidOffline(false);
  await phase('initial-sync');
  fixture.androidOffline(true);
  const first = (await feed())[0];
  assert.deepEqual(await read(first.noteId), { noteId: first.noteId, revision: 1, text: 'Walked 5 minutes.' });
  await phase('offline-edit');
  assert.deepEqual(await read(first.noteId), first);

  fixture.androidOffline(false);
  await phase('drop-reply');
  const second = { noteId: first.noteId, revision: 2, text: 'Walked 10 minutes.' };
  assert.deepEqual(await read(first.noteId), second);
  assert.deepEqual(await feed(), [first, second]);
  t.diagnostic('B read revision 2 and its single feed entry before retry');
  const offlineCopyB = await read(first.noteId);
  await phase('retry');
  assert.deepEqual(await feed(), [first, second]);

  const operationB = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: offlineCopyB.noteId,
    baseRevision: offlineCopyB.revision, text: 'Walked 15 minutes.' };
  const winning = (await fixture.request('b', '/operations', { method: 'POST', body: operationB })).body.note;
  assert.deepEqual(winning, { noteId: first.noteId, revision: 3, text: 'Walked 15 minutes.' });
  await phase('overlap');
  fixture.androidOffline(true);
  await phase('recover');
  assert.deepEqual(await read(first.noteId), winning);
  assert.deepEqual(await feed(), [first, second, winning]);
  fixture.androidOffline(false);
  await phase('page-first');
  await phase('page-resume');
});

async function adb(...args) {
  try {
    // The local HTTPS relay must be able to answer while Android instrumentation runs.
    const { stdout } = await run('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 180_000 });
    return stdout;
  } catch (error) {
    const phase = args.includes('fixture_phase') ? args[args.indexOf('fixture_phase') + 1] : null;
    const detail = phase ? '' : (error.stderr ?? '').trim();
    // execFile's error message can include the fixture credential from the command line.
    throw new Error(`ADB ${phase ?? args[0]} failed (${error.signal ?? error.code ?? 'unknown status'})${detail ? `: ${detail}` : ''}`);
  }
}
