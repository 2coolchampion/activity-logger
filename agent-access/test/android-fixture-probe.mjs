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

  await phase('delete-offline-edit');
  fixture.androidOffline(true);
  assert.deepEqual(await read(first.noteId), winning);
  const deletion = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: first.noteId,
    baseRevision: winning.revision, kind: 'delete' };
  const writeB = (body) => fixture.request('b', '/operations', { method: 'POST', body });
  const tombstone = { noteId: first.noteId, revision: 4, deleted: true };
  assert.deepEqual((await writeB(deletion)).body, { kind: 'accepted', tombstone });
  assert.equal((await fixture.request('b', `/notes/${first.noteId}`)).status, 404);
  const deletionPage = (await fixture.request('b', '/changes')).body;
  assert.deepEqual(deletionPage.changes, [first, second, winning, tombstone]);
  fixture.androidOffline(false);
  await phase('delete-pull-tombstone');

  const createSeed = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: randomUUID(),
    baseRevision: null, text: 'Walked 5 minutes.' };
  const seed = (await writeB(createSeed)).body.note;
  assert.equal((await fixture.request('b', '/compact', { method: 'POST' })).status, 200);
  assert.equal((await fixture.request('b', `/changes?after=${deletionPage.cursor}`)).status, 410);
  const { cursor: checkpoint } = (await fixture.request('b', '/snapshot')).body;
  await phase('delete-snapshot');

  const editSeed = { ...createSeed, operationId: randomUUID(), baseRevision: 1, text: 'Walked 15 minutes.' };
  const latest = (await writeB(editSeed)).body.note;
  const beforeRetry = (await fixture.request('b', `/changes?after=${checkpoint}`)).body;
  assert.deepEqual(beforeRetry.changes, [latest]);
  await phase('delete-drop-reply');
  const dropped = fixture.androidWrites.at(-1);
  assert.deepEqual(dropped.result, { kind: 'deleted', tombstone, incomingText: 'Walked 10 minutes.' });
  assert.deepEqual((await fixture.request('b', `/changes?after=${checkpoint}`)).body, beforeRetry);
  await phase('delete-retry');
  assert.deepEqual(fixture.androidWrites.at(-1), dropped);
  assert.deepEqual((await fixture.request('b', `/changes?after=${checkpoint}`)).body, beforeRetry);
  t.diagnostic('A replayed the same deleted outcome after restart, with no accepted feed entry');

  fixture.androidOffline(true);
  await phase('delete-recover');
  assert.deepEqual((await fixture.request('b', `/changes?after=${beforeRetry.cursor}`)).body.changes, []);
  fixture.androidOffline(false);
  await phase('delete-save-new');
  const savedChanges = (await fixture.request('b', `/changes?after=${beforeRetry.cursor}`)).body.changes;
  assert.equal(savedChanges.length, 1);
  const [created] = savedChanges;
  assert.notEqual(created.noteId, first.noteId);
  assert.notEqual(created.noteId, seed.noteId);
  assert.deepEqual(await read(created.noteId), { noteId: created.noteId, revision: 1, text: 'Walked 10 minutes.' });
  assert.equal((await fixture.request('b', `/notes/${first.noteId}`)).status, 404);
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
