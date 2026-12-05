import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { enrollmentHttpsRelay } from './enrollment-https-relay.mjs';
import { startStagingWorker } from './staging-worker.mjs';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);
const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const journalId = 'synthetic-walk';
const replacementPath = '/v1/replacement';
const river = 'fixture-river';
const retireLater = 'fixture-retire-later';
const retiredBeforeJoin = 'fixture-retired';
const walk = 'Walked 25 minutes along the river. 🌱 e\u0301\n雪';
const bikeLights = ' Picked up bike lights.';
const walkedHome = ' Walked home.';
const replacementNote = 'Adjusted the rear brake.';
const createdAt = Date.parse('2026-12-01T10:00:00Z');

test('a replacement Android phone reviews, retries, and joins the activated journal through browser sign-in',
  { timeout: 360_000 }, async (t) => {
    assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
    await adb('install', '-r', '../app/build/outputs/apk/debug/app-debug.apk');
    await adb('install', '-r', '../app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
    assert.match((await adbShell('pm', 'clear', app)).stdout, /Success/);

    const worker = await startStagingWorker(t, { activation: true });
    const oldPhone = await activateOldPhone(worker);
    const changed = addText(oldPhone.note, bikeLights);
    const later = addText(changed, walkedHome);
    const initial = await oldPhone.read('/snapshot');
    assert.equal(initial.cursor, oldPhone.cursor);
    const [alreadyRetired] = initial.retired;
    assert.deepEqual(initial.retired, [{ noteId: retiredBeforeJoin, revision: 1, deleted: true }]);

    let heldSnapshot;
    let snapshotDownloads = 0;
    let changesDuringDownload;
    let checkingDriveRecovery = false;
    const relay = await enrollmentHttpsRelay(t, worker, async (envelope) => {
      if (checkingDriveRecovery) return envelope;
      snapshotDownloads++;
      if (snapshotDownloads > 2) throw new Error('Joining and reopening should need only the failed download and its Retry');
      if (heldSnapshot) return heldSnapshot;

      assert.equal(envelope.digest, digest(envelope.payload));
      assert.deepEqual(JSON.parse(envelope.payload), { journalId, ...initial });
      heldSnapshot = envelope;
      await oldPhone.write(changed.id, changed);
      await oldPhone.write(retireLater, null);
      changesDuringDownload = await oldPhone.changes(initial.cursor);
      assert.deepEqual(changesDuringDownload.changes, [asRevision(changed, 2),
        { noteId: retireLater, revision: 2, deleted: true }]);

      // Alter the authenticated bytes while leaving the JSON object and its advertised digest unchanged.
      return { digest: envelope.digest, payload: envelope.payload + ' ' };
    });
    const reverse = `tcp:${new URL(relay.origin).port}`;
    await adb('reverse', reverse, reverse);
    t.after(() => adb('reverse', '--remove', reverse));
    const phase = enrollmentPhases(t, relay, {
      accepted_note_id: river, accepted_before: walk, accepted_after: changed.text,
      accepted_reopened: later.text, replacement_note: replacementNote,
    });
    const signIn = (url) => completeBrowserSignIn(relay, worker.ownerCode, url);
    const completed = (path) => relay.requests.filter((attempt) =>
      attempt.path === replacementPath + path && attempt.status >= 200 && attempt.status < 300 && attempt.replied);

    await phase('replacement-enrollment-cancel', signIn);
    const [cancelled] = completed('/start');
    assert.ok(cancelled, 'Android must create a browser sign-in request');
    assert.ok(completed(`/requests/${cancelled.started.requestId}/review`).length > 0);
    assert.equal(completed(`/requests/${cancelled.started.requestId}/cancel`).length, 1);
    assert.equal(relay.requests.some(({ path }) => /\/(confirm|redeem|snapshot|live-batches)$/.test(path)), false);
    assert.deepEqual(await oldPhone.read('/snapshot'), initial);
    t.diagnostic('Browser sign-in opened Android review. Cancelling preserved the older local copy and left the old enrollment unchanged.');

    await phase('replacement-enrollment', signIn);
    const [, joined] = completed('/start');
    assert.ok(joined && joined.started.requestId !== cancelled.started.requestId);
    const request = `/requests/${joined.started.requestId}`;
    const [confirmation] = completed(request + '/confirm');
    const [redemption] = completed(request + '/redeem');
    const snapshots = completed('/snapshot');
    const [firstDownload, retry] = snapshots;
    assert.equal(snapshots.length, 2);
    assert.ok(confirmation && redemption);
    assert.ok(relay.requests.indexOf(confirmation) < relay.requests.indexOf(redemption));
    assert.ok(relay.requests.indexOf(redemption) < relay.requests.indexOf(firstDownload));
    const feed = completed('/changes');
    assert.ok(feed.length > 0);
    assert.equal(feed[0].search.get('after'), initial.cursor);
    assert.ok(relay.requests.indexOf(retry) < relay.requests.indexOf(feed[0]), 'Catch-up must wait for a verified snapshot');
    t.diagnostic('Android kept its older copy available at Retry, then opened the verified snapshot and applied the old-phone edit and retirement from its checkpoint.');

    const newSaves = await oldPhone.changes(changesDuringDownload.cursor);
    assert.equal(newSaves.changes.length, 1);
    const [saved] = newSaves.changes;
    assert.equal(saved.revision, 1);
    assert.equal(saved.text, replacementNote);
    assert.equal(saved.migration.text, replacementNote);
    assert.deepEqual(await oldPhone.read('/notes/' + saved.noteId), saved);

    const beforeReopen = relay.requests.length;
    await oldPhone.write(later.id, later);
    await phase('replacement-enrollment-reopen');
    const reopen = relay.requests.slice(beforeReopen);
    assert.ok(reopen.some(({ path, search, status }) => path === replacementPath + '/changes' && status === 200 &&
      [changesDuringDownload.cursor, newSaves.cursor].includes(search.get('after'))));
    assert.equal(completed('/snapshot').length, 2);
    const final = await oldPhone.changes(initial.cursor);
    assert.deepEqual(final.changes, [...changesDuringDownload.changes, saved, asRevision(later, 3)]);
    assert.deepEqual(await oldPhone.changes(final.cursor), { changes: [], cursor: final.cursor, more: false });
    const oldSnapshot = await oldPhone.read('/snapshot');
    assert.deepEqual(oldSnapshot.retired, [changesDuringDownload.changes[1], alreadyRetired]);
    t.diagnostic('The old phone read the replacement save and remained able to write. A fresh Android process reopened the verified cache and caught up to the later old-phone edit.');

    checkingDriveRecovery = true;
    const beforeDriveRecovery = relay.requests.length;
    await phase('replacement-drive-recovery');
    assert.ok(relay.requests.slice(beforeDriveRecovery).every(({ path }) => path !== replacementPath + '/snapshot'),
      'Recovery should use the locally verified checkpoint without downloading the snapshot again');
    const restoredText = 'Discard this synthetic note during staging';
    const recovered = await oldPhone.changes(final.cursor);
    const [copy, edit] = recovered.changes;
    assert.equal(recovered.changes.length, 2);
    assert.equal(copy.text, restoredText);
    assert.equal(edit.text, restoredText + '. Added after recovery.');
    assert.notEqual(copy.noteId, retiredBeforeJoin);
    assert.equal(edit.noteId, copy.noteId);
    assert.equal(copy.revision, 1);
    assert.equal(edit.revision, 2);
    assert.equal(edit.migration.created_at_ms, copy.migration.created_at_ms);
    assert.deepEqual((await oldPhone.read('/snapshot')).retired, oldSnapshot.retired);
    t.diagnostic('After confirmed enrollment, Android inspected an older synthetic backup, copied retired text as a new note, and verified the original, new, edited, and unchanged backup generations.');
  });

async function activateOldPhone(worker) {
  const stagePath = '/v1/staging-fixture/' + randomUUID();
  const note = {
    id: river, text: walk, formatting: '[["b",0,6]]', created_at_ms: createdAt, updated_at_ms: createdAt + 250,
    legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
    history: [{ sequence: 1, group_id: 1, at_ms: createdAt + 250, kind: 'insert', offset_utf16: 0,
      removed: '', inserted: walk, gap_ms: 3000 }],
  };
  const retiredText = 'Put the broken bike lock in the bin.';
  const retiring = { ...note, id: retireLater, text: retiredText, formatting: '[]',
    history: [{ ...note.history[0], inserted: retiredText }] };
  const seed = [[retiring.id, retiring], [retiredBeforeJoin, null], [note.id, note]];
  const stage = (operation, value) => requestJson(worker, stagePath + operation, worker.stageKey, value);
  let number = 0;
  async function send(operation, noteId, item) {
    number++;
    const result = await stage(operation, { number, sequence: number, noteId, offset: 0,
      part: item === null ? null : JSON.stringify(item), final: true });
    assert.deepEqual(result, { acknowledged: number });
  }
  for (const [id, item] of seed) await send('/batches', id, item);
  const manifest = digest('staged-text-v1\n' + seed.map(([id, item]) =>
    item === null ? `deleted ${id}\n` : `note ${id} ${digest(JSON.stringify(item))}\n`).join(''));
  const checkpoint = { through: number, sequence: number, manifest };
  assert.deepEqual(await stage(`/checkpoint?through=${number}`), checkpoint);
  const active = await stage('/activation', checkpoint);
  assert.equal(active.state, 'active');
  assert.ok(active.cursor);
  const read = (path) => requestJson(worker, '/v1/fixture' + path, worker.fixtureKey);
  return { note, read, cursor: active.cursor,
    write: (id, item) => send('/live-batches', id, item),
    changes: (cursor) => read('/changes?' + new URLSearchParams({ after: cursor })),
  };
}

function addText(note, inserted) {
  const at = note.updated_at_ms + 250;
  return { ...note, text: note.text + inserted, updated_at_ms: at, history: [...note.history, {
    sequence: note.history.length + 1, group_id: 1, at_ms: at, kind: 'insert', offset_utf16: note.text.length,
    removed: '', inserted, gap_ms: 3000,
  }] };
}

function asRevision(migration, revision) {
  return { noteId: migration.id, revision, text: migration.text, migration };
}

async function requestJson(worker, path, key, value) {
  const response = await fetch(worker.origin + path, {
    method: value === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value), signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();
  assert.equal(response.status, 200, `${path} returned ${body}`);
  return JSON.parse(body);
}

function enrollmentPhases(t, relay, notes) {
  const pids = new Set();
  const args = Object.entries({ fixture_origin: relay.origin, fixture_cert: relay.cert.toString('base64'), ...notes })
    .flatMap(([name, value]) => ['-e', name, value]);
  return async (name, signIn) => {
    await adbShell('am', 'force-stop', app);
    const operation = adbShell('am', 'instrument', '-w', '-r', '-e', 'enrollment_phase', name,
      ...args, `${app}.test/${app}.RestoreProbeInstrumentation`);
    const complete = operation.then(({ stdout }) => {
      assert.match(stdout, /INSTRUMENTATION_STATUS_CODE: 0\b/, stdout);
      assert.doesNotMatch(stdout, /INSTRUMENTATION_STATUS_CODE: -\d/, stdout);
      const pid = stdout.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
      assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
      pids.add(pid);
      t.diagnostic(`${name} passed (Android PID ${pid})`);
    });
    if (signIn) await Promise.all([complete, browserUrl(operation.child.stdout).then(signIn)]);
    else await complete;
  };
}

function browserUrl(stream) {
  return new Promise((resolve, reject) => {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', function read(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      const prefix = 'INSTRUMENTATION_STATUS: fixture_browser_url=';
      for (const line of lines) {
        if (line.startsWith(prefix)) {
          stream.removeListener('data', read);
          resolve(line.slice(prefix.length));
          return;
        }
      }
    });
    stream.once('end', () => reject(new Error('Android did not open the owner sign-in URL in the browser')));
  });
}

async function completeBrowserSignIn(relay, ownerCode, openedUrl) {
  const started = relay.requests.find(({ started }) => started?.signInUrl === openedUrl)?.started;
  assert.ok(started, 'The Android browser intent must open the URL returned by the Worker');
  const signIn = new URL(openedUrl);
  assert.equal(signIn.origin, relay.origin);
  const page = await relay.browserRequest(signIn);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  const form = page.body.match(/<form\b([^>]*)>/i)?.[1];
  assert.match(form ?? '', /\bmethod=["']post["']/i);
  assert.match(page.body, /<input\b[^>]*\bname=["']code["']/i);
  const action = form?.match(/\baction=["']([^"']*)["']/i)?.[1];
  const target = new URL(action || signIn.href, signIn);
  assert.equal(target.origin, signIn.origin);
  const body = new URLSearchParams({ code: ownerCode }).toString();
  const signedIn = await relay.browserRequest(target, { method: 'POST', headers: {
    Origin: signIn.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
  }, body });
  assert.equal(signedIn.status, 200);
  const href = signedIn.body.match(/\bhref=["'](io\.github\.twocoolchampion\.activitylogger\.enrollment:\/\/callback\?[^"']+)["']/i)?.[1];
  assert.ok(href, 'The owner sign-in form must return the Android callback');
  const callback = new URL(href.replaceAll('&amp;', '&'));
  assert.equal(callback.searchParams.get('requestId'), started.requestId);
  assert.match(callback.searchParams.get('reviewProof') ?? '', /^[a-f0-9]{64}$/);
  const { stdout } = await adbShell('am', 'start', '-W', '-a', 'android.intent.action.VIEW',
    '-c', 'android.intent.category.BROWSABLE', '-d', callback.href);
  assert.match(stdout, /Status: ok/, stdout);
}

async function adb(...args) {
  const { stdout } = await run('adb', ['-s', serial, ...args], { timeout: 30_000 });
  return stdout;
}

function adbShell(...args) {
  const command = args.map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
  return run('adb', ['-s', serial, 'shell', command], { timeout: 120_000, maxBuffer: 1024 * 1024 });
}
