import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startFixtureWorker } from './fixture-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);

test.before(() => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
});

// Run after connectedDebugAndroidTest has installed the app and instrumentation APKs.
test('Android note editor, process restart, and recovery against a disposable HTTPS fixture', async (t) => {
  await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const fixture = await startFixtureWorker(t);
  const phase = await connectProbe(t, fixture);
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

test('Android keeps a blocked edit across restart and replays it once after an APK update', async (t) => {
  const olderApk = process.env.FIXTURE_UNSUPPORTED_APK;
  assert.ok(olderApk, 'Build an older debug APK with -PfixtureSyncUpgradeFrom and set FIXTURE_UNSUPPORTED_APK');
  // The earlier proof or connected checks may have installed the newer debug APK.
  // Allow a downgrade only to arrange the starting point on this disposable emulator.
  const newerApk = '../app/build/outputs/apk/debug/app-debug.apk';
  await adb('install', '-r', '-d', olderApk);
  const oldCode = await installedVersionCode();
  await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
  const fixture = await startFixtureWorker(t, { supportedVersions: '1,2' });
  const phase = await connectProbe(t, fixture);
  const feed = async () => (await fixture.request('b', '/changes', { version: '2' })).body.changes;
  const writeB = (body) => fixture.request('b', '/operations', { method: 'POST', body, version: '2' });

  await phase('configure');
  await phase('create');
  await phase('initial-sync');
  const [first] = await feed();
  assert.equal(first.text, 'Walked 5 minutes.');
  assert.ok(fixture.androidRequests.some(({ version, status }) => version === '1' && status === 200));
  t.diagnostic(`Enrolled Android APK code ${oldCode}, sync v1, with Worker versions 1 and 2`);

  await fixture.restartWorker('2');
  await phase('update-blocked-edit');
  assert.ok(fixture.androidRequests.some(({ path, version, status }) =>
    path.startsWith('/v1/fixture/changes?') && version === '1' && status === 426));
  const attemptedWrite = { journalId: 'synthetic-walk', operationId: randomUUID(),
    noteId: first.noteId, baseRevision: 1, text: 'Walked 10 minutes.' };
  const rejected = await fixture.request('a', '/operations', { method: 'POST', version: '1', body: attemptedWrite });
  assert.deepEqual(rejected, { status: 426, body: { error: 'update_required' } });
  fixture.androidOffline(true);
  await phase('update-offline-restart');
  assert.deepEqual(await feed(), [first]);
  assert.equal(fixture.androidWrites.length, 1);
  t.diagnostic('Worker v2 blocked Android v1; the editor saved the walk edit and showed it after an offline restart');

  const catchUp = (await writeB({ journalId: 'synthetic-walk', operationId: randomUUID(), noteId: randomUUID(),
    baseRevision: null, text: 'Walked 15 minutes.' })).body.note;
  assert.deepEqual(await feed(), [first, catchUp]);
  fixture.androidOffline(false);
  await fixture.restartWorker('2', { revokeAndroid: true });
  await adb('install', '-r', newerApk);
  const newCode = await installedVersionCode();
  assert.ok(newCode > oldCode, `Expected an Android upgrade from ${oldCode} to ${newCode}`);
  await phase('update-revoked');
  assert.ok(fixture.androidRequests.some(({ path, version, status }) =>
    path.startsWith('/v1/fixture/changes?') && version === '2' && status === 401));
  const deniedWrite = await fixture.request('a', '/operations', { method: 'POST', version: '2', body: attemptedWrite });
  assert.equal(deniedWrite.status, 401);
  assert.deepEqual(await feed(), [first, catchUp]);
  assert.equal(fixture.androidWrites.length, 1);
  t.diagnostic('The APK update kept the local edit, cleared the obsolete update prompt, and granted no cloud access');

  // Restore fixture access to prove the same APK and pending edit can catch up and replay.
  await fixture.restartWorker('2');
  await phase('update-replay');
  const replayed = { noteId: first.noteId, revision: 2, text: 'Walked 10 minutes.' };
  const writes = fixture.androidWrites;
  assert.deepEqual(writes.at(-1).result, { kind: 'accepted', note: replayed });
  assert.deepEqual(await feed(), [first, catchUp, replayed]);
  assert.ok(fixture.androidRequests.some(({ path, version, status }) =>
    path === '/v1/fixture/operations' && version === '2' && status === 200));
  await phase('update-retry');
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.at(-1), writes.at(-2));
  assert.deepEqual(await feed(), [first, catchUp, replayed]);
  t.diagnostic(`Installed APK code ${newCode}, sync v2, in place; caught up and retried a single accepted walk-note revision`);
});

async function installedVersionCode() {
  const output = await adb('shell', 'dumpsys', 'package', app);
  const match = output.match(/versionCode=(\d+)\b/);
  assert.ok(match, 'Android did not report the installed APK version code');
  return Number(match[1]);
}

async function connectProbe(t, fixture) {
  const port = `tcp:${new URL(fixture.origin).port}`;
  await adb('reverse', port, port);
  t.after(() => adb('reverse', '--remove', port));
  const pids = new Set();
  return async function phase(name) {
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
  };
}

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
