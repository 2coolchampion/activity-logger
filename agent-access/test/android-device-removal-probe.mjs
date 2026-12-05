import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { test } from 'node:test';
import { adb, adbShell, androidPhases, completeBrowserSignIn, enrollmentPhases } from './android-enrollment-support.mjs';
import { deviceAction } from './device-management-forms.mjs';
import { enrollmentHttpsRelay } from './enrollment-https-relay.mjs';
import { startStagingWorker } from './staging-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const currentApk = '../app/build/outputs/apk/debug/app-debug.apk';
const probeApk = '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk';
const stagePrefix = '/v1/staging-fixture/';
const browserPath = '/v1/replacement/devices';
const oldQueuedNote = 'Picked up bike lights';
const oldRejectedNote = 'Patched my old inner tube';
const oldLocalNote = 'Set aside a spare bike light';
const replacementNote = 'Adjusted the rear brake.';

test('owner removes an old phone and the replacement keeps syncing', { timeout: 420_000 }, async (t) => {
  assert.match(process.env.ANDROID_SERIAL ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator');
  const oldApk = process.env.FIXTURE_UNSUPPORTED_APK;
  assert.ok(oldApk, 'Build the fixture APK with -PfixtureSyncUpgradeFrom');
  await access(oldApk);

  for (const joinFirst of [true, false]) {
    await t.test(joinFirst ? 'remove after the pending note reaches the replacement' : 'remove a lost phone before join and update it later',
      async (t) => {
        // The two phones use separate Android fixture SQLite directories even on the same disposable emulator.
        await adb('install', '-r', '-d', joinFirst ? currentApk : oldApk);
        await adb('install', '-r', probeApk);
        assert.match((await adbShell('pm', 'clear', app)).stdout, /Success/);
        const beforeVersion = await versionCode();
        const worker = await startStagingWorker(t, { activation: true });
        let oldPhoneOffline = false;
        const relay = await enrollmentHttpsRelay(t, worker, (snapshot) => snapshot, {
          allowRequest: (url) => !oldPhoneOffline || !url.pathname.startsWith(stagePrefix),
        });
        const reverse = `tcp:${new URL(relay.origin).port}`;
        await adb('reverse', reverse, reverse);
        t.after(() => adb('reverse', '--remove', reverse));
        const notes = { old_queued_note: oldQueuedNote, replacement_note: replacementNote };
        const old = androidPhases(t, 'migration_phase', relay, {
          ...notes, fixture_key: worker.stageKey, old_rejected_note: oldRejectedNote, old_local_note: oldLocalNote,
          queued_before_removal: joinFirst ? 'synced' : 'pending',
        });
        const replacement = enrollmentPhases(t, relay, { ...notes, accepted_note_id: 'unused-during-removal' });
        const signIn = (url) => completeBrowserSignIn(relay, worker.ownerCode, url);
        await old('device-removal-stage');
        const activation = relay.requests.find(({ method, path, status }) => method === 'POST' &&
          path.startsWith(stagePrefix) && path.endsWith('/activation') && status === 200);
        assert.ok(activation, 'Original Android journal must activate the disposable Worker');
        const session = activation.path.split('/')[3];
        const originalPath = stagePrefix + session;
        const observer = () => readSnapshot(worker, '/v1/fixture/snapshot', worker.otherKey);
        const beforeRemoval = await readSnapshot(worker, originalPath + '/snapshot', worker.stageKey);
        assert.ok(beforeRemoval.notes.length);

        oldPhoneOffline = true;
        await network(false);
        try {
          await old('device-removal-queue-offline');
        } finally {
          await network(true);
        }
        assert.equal((await observer()).notes.some(({ text }) => text === oldQueuedNote), false);

        const removeOriginal = (url) => confirmDeviceRemoval(relay, worker.ownerCode, url, session);
        if (joinFirst) {
          await replacement('device-removal-join', signIn);
          oldPhoneOffline = false;
          await old('device-removal-drain');
          await replacement('device-removal-after-join', removeOriginal);
          t.diagnostic('A joined replacement read the original phone’s queued bike-lights note before owner confirmation removed the original.');
        } else {
          await replacement('device-removal-before-join', removeOriginal);
          assert.equal(relay.requests.some(({ path }) => path === '/v1/replacement/start'), false);
          await replacement('device-removal-join-after-loss', signIn);
          await adb('install', '-r', currentApk);
          assert.ok(await versionCode() > beforeVersion, 'The same app and data must upgrade in place');
          t.diagnostic('The owner removed the offline original before any replacement request; the replacement then joined on its own.');
        }

        await replacement('device-removal-replacement-write');
        const resultsBeforeOldReconnect = await observer();
        assert.equal(resultsBeforeOldReconnect.notes.some(({ text }) => text === oldQueuedNote), joinFirst);
        assert.ok(resultsBeforeOldReconnect.notes.some(({ text }) => text === replacementNote));
        for (const endpoint of ['/snapshot', `/changes?after=${beforeRemoval.cursor}`, '/activation']) {
          const denied = await fetch(worker.origin + originalPath + endpoint,
            { headers: { Authorization: `Bearer ${worker.stageKey}` }, signal: AbortSignal.timeout(15_000) });
          assert.equal(denied.status, 401);
          assert.deepEqual(await denied.json(), { error: 'device_removed' });
        }

        oldPhoneOffline = false;
        const firstReconnect = relay.requests.length;
        await old('device-removal-old-learns');
        const deniedWrites = relay.requests.slice(firstReconnect).filter(({ path }) => path === originalPath + '/live-batches');
        assert.ok(deniedWrites.length && deniedWrites.every(({ status, version }) => status === 401 && version === '2'));
        assert.ok(joinFirst || relay.requests.some(({ path, version }) => path === activation.path && version === '1'));

        await network(false);
        try {
          await old('device-removal-old-reopen-offline');
        } finally {
          await network(true);
        }
        assert.deepEqual(await observer(), resultsBeforeOldReconnect);
        t.diagnostic('The removed original kept its saved journal across process restart and saved another note offline. Its reads and reconnect write were refused.');
      });
  }
});

async function confirmDeviceRemoval(relay, code, openedUrl, session) {
  const url = new URL(openedUrl);
  assert.equal(url.origin, relay.origin);
  assert.equal(url.pathname, browserPath);
  const landing = await relay.browserRequest(url);
  assert.equal(landing.status, 200);
  assert.match(landing.body, /Manage synced phones/);
  assert.doesNotMatch(landing.body, /Original phone/);
  const submit = (values) => {
    const body = new URLSearchParams(values).toString();
    return relay.browserRequest(url, { method: 'POST', headers: {
      Origin: url.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
    }, body });
  };
  const list = await submit({ action: 'list', code });
  assert.equal(list.status, 200);
  const device = `original:${session}`;
  const review = await submit(deviceAction(list.body, 'review', device));
  assert.equal(review.status, 200);
  assert.match(review.body, /Remove Original phone\?/);
  assert.match(review.body, /Notes saved on this phone stay/);
  const removed = await submit(deviceAction(review.body, 'remove', device));
  assert.equal(removed.status, 200);
  assert.match(removed.body, /Original phone was removed/);
}

async function readSnapshot(worker, path, key) {
  const response = await fetch(worker.origin + path, {
    headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function versionCode() {
  const installed = (await adbShell('dumpsys', 'package', app)).stdout.match(/\bversionCode=(\d+)/)?.[1];
  assert.ok(installed, 'Android must report the installed version code');
  return Number(installed);
}

async function network(online) {
  const state = online ? 'enable' : 'disable';
  await adbShell('cmd', 'connectivity', 'airplane-mode', online ? 'disable' : 'enable');
  await adbShell('svc', 'wifi', state);
  await adbShell('svc', 'data', state);
}
