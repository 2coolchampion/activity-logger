import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { enrollmentHttpsRelay } from './enrollment-https-relay.mjs';
import { createRehearsal } from './release-rehearsal-worker.mjs';

const handset = process.env.ACTIVITY_LOGGER_HANDSET_REHEARSAL === 'true';
const namespace = 'io.github.twocoolchampion.activitylogger';
const app = handset ? namespace + '.rehearsal' : namespace;
const variant = handset ? 'handsetRehearsal' : 'debug';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);
const path = '/v1/journal-staging';
const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

test('the regular Android journal stages, activates, syncs, and returns to local use', { timeout: 720_000 }, async (t) => {
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a disposable Android emulator with ANDROID_SERIAL');
  await adb('install', '-r', `../app/build/outputs/apk/${variant}/app-${variant}.apk`);
  await adb('install', '-r', `../app/build/outputs/apk/androidTest/${variant}/app-${variant}-androidTest.apk`);
  assert.match((await shell('pm', 'clear', app)).stdout, /Success/);
  const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    "INSERT INTO synced_fixture_journals (journal, active) VALUES ('release-rehearsal-staged', 0)");
  await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_READS: 'true', RELEASE_SYNC_JOURNAL: 'release-rehearsal-staged' });
  const relay = await enrollmentHttpsRelay(t, worker, undefined, {
    startPath: path + '/start', batchPath: /\/(?:live-)?batches$/, activationPath: /\/activation$/,
    stopPath: /\/sessions\/[^/]+\/(?:cancel|rollback)$/,
  });
  const reversePort = `tcp:${new URL(relay.origin).port}`;
  await adb('reverse', reversePort, reversePort);
  t.after(() => adb('reverse', '--remove', reversePort));
  const pids = new Set();
  const phaseArgs = ['-e', 'fixture_origin', relay.origin, ...(handset
    ? ['-e', 'fixture_fingerprint', hash(new X509Certificate(relay.cert).raw), '-e', 'fixture_owner_code', worker.ownerCode]
    : ['-e', 'fixture_cert', relay.cert.toString('base64')])];
  async function phase(name, needsSignIn = false) {
    await shell('am', 'force-stop', app);
    const operation = shell('am', 'instrument', '-w', '-r', '-e', 'release_staging_phase', name, ...phaseArgs,
      `${app}.test/${namespace}.RestoreProbeInstrumentation`);
    const status = operation.then(({ stdout }) => {
      assert.match(stdout, /INSTRUMENTATION_STATUS_CODE: 0\b/, stdout);
      assert.doesNotMatch(stdout, /INSTRUMENTATION_STATUS_CODE: -\d/, stdout);
      const pid = stdout.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
      assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
      pids.add(pid);
      t.diagnostic(`${name} passed (Android PID ${pid})`);
    });
    await Promise.all([status, needsSignIn && !handset ? readBrowserUrl(operation.child.stdout).then(signIn) : undefined]);
  }
  async function signIn(url) {
    const started = relay.requests.find(({ started }) => started?.signInUrl === url)?.started;
    assert.ok(started, 'Android should launch the exact owner form returned by the Worker');
    const form = await relay.browserRequest(url);
    assert.equal(form.status, 200);
    assert.match(form.body, /name="code"/);
    const body = new URLSearchParams({ code: worker.ownerCode }).toString();
    const page = await relay.browserRequest(url, { method: 'POST', headers: {
      Origin: relay.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
    }, body });
    assert.equal(page.status, 200);
    const callback = page.body.match(/href="(io\.github\.twocoolchampion\.activitylogger\.staging:[^"]+)"/)?.[1];
    assert.ok(callback, 'Owner form must return an Android callback');
    const href = new URL(callback.replace('&amp;', '&'));
    assert.equal(href.searchParams.get('requestId'), started.requestId);
    const { stdout } = await shell('am', 'start', '-W', '-a', 'android.intent.action.VIEW',
      '-c', 'android.intent.category.BROWSABLE', '-d', href.href);
    assert.match(stdout, /Status: ok/, stdout);
  }
  let stagingRequestsStart = 0;
  const batches = () => relay.requests.slice(stagingRequestsStart).filter(({ batch }) => batch);
  const batchOutcomes = () => JSON.stringify(batches().map(({ status, interrupted, replied }) =>
    ({ status: status ?? null, interrupted: interrupted ?? null, replied: replied === true })));
  const sql = (statement) => JSON.parse(worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--json', '--command', statement))[0].results;
  const rows = () => sql('SELECT session_id, batch_number, request_body FROM staged_text_batches ORDER BY batch_number');

  await phase('release-cancel', true);
  if (handset) {
    assert.equal(relay.requests.filter(({ path: route }) => route === path + '/start').length, 1,
      'A mismatched pin must fail before sending an HTTP request');
    assert.equal(relay.requests.filter(({ path: route, method, status }) =>
      route.startsWith(path + '/browser/') && method === 'POST' && status === 200).length, 1);
  }
  assert.equal(relay.requests.filter(({ path }) => path.endsWith('/cancel')).length, 1);
  assert.equal(relay.requests.filter(({ path }) => path.endsWith('/redeem')).length, 0);
  assert.deepEqual(rows(), []);
  await phase('release-abandon', true);
  assert.equal(relay.requests.filter(({ path, status }) => path.endsWith('/redeem') && status === 200).length, 1);
  assert.equal(relay.requests.filter(({ path, status }) => path.endsWith('/cancel') && status === 200).length, 2);
  assert.deepEqual(batches(), []);
  assert.deepEqual(rows(), []);

  relay.dropStopReply(true);
  await phase('release-discard-lost', true);
  const discard = relay.requests.findLast(({ stop }) => stop?.state === 'cancelled');
  assert.ok(discard && discard.status === 200 && discard.interrupted === 'after-commit');
  assert.ok(batches().some(({ replied, status }) => replied && status === 200), 'The discarded stage must have contained a committed batch');
  assert.deepEqual(rows(), []);
  relay.dropStopReply(false);
  await phase('release-discard-restart');
  assert.ok(relay.requests.some(({ method, path, status, replied }) =>
    method === 'GET' && path === discard.path.replace(/cancel$/, 'finish') && status === 200 && replied));
  stagingRequestsStart = relay.requests.length;

  relay.interruptBatches('before-commit');
  await phase('release-before-commit', true);
  assert.equal(relay.requests.filter(({ path, status }) => path.endsWith('/redeem') && status === 200).length, 3);
  assert.deepEqual(rows(), []);
  const first = batches()[0];
  assert.equal(first?.interrupted, 'before-commit', batchOutcomes());
  assert.ok(batches().every(({ path, batch }) => path === first.path && batch === first.batch));

  relay.interruptBatches('after-commit');
  await phase('release-after-commit');
  assert.ok(batches().some(({ status, interrupted }) => status === 200 && interrupted === 'after-commit'), batchOutcomes());
  const committed = rows();
  assert.equal(committed.length, 1, batchOutcomes());
  assert.equal(committed[0].request_body, first.batch);

  relay.interruptBatches(undefined);
  await phase('release-resume');
  const staged = rows();
  assert.ok(staged.length >= 4);
  assert.equal(new Set(staged.map(({ session_id }) => session_id)).size, 1);
  assert.deepEqual(staged.map(({ batch_number }) => batch_number), staged.map((_, index) => index + 1));
  assert.equal(relay.requests.filter(({ path, status }) => path.endsWith('/redeem') && status === 200).length, 3);
  const latest = new Map();
  for (const { request_body: body } of staged) {
    const event = JSON.parse(body);
    assert.ok(event.final, 'Small test notes should fit in one fragment');
    latest.set(event.noteId, event.part);
  }
  const formatted = JSON.parse(latest.get('release-formatted-note'));
  assert.equal(formatted.text, 'Formatted text 🌱');
  assert.equal(formatted.formatting, '[["b",0,9]]');
  assert.equal(formatted.created_at_ms, 1000);
  assert.equal(formatted.updated_at_ms, 5000);
  assert.equal(formatted.zone_id_at_capture, 'Europe/Zagreb');
  assert.deepEqual(formatted.history.map(({ inserted }) => inserted), ['Formatted', ' text 🌱']);
  assert.equal(latest.get('release-delete-note'), null);
  assert.equal(latest.has('release-local-recording'), false);
  assert.ok([...latest.values()].some((part) => part && JSON.parse(part).text === 'Saved later through the regular editor.'));
  const checkpoint = relay.requests.findLast(({ path }) => path.includes('/checkpoint'));
  assert.equal(checkpoint.status, 200);
  assert.equal(checkpoint.search.get('through'), String(staged.length));
  const lines = [...latest].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([id, part]) => part === null ? `deleted ${id}\n` : `note ${id} ${hash(part)}\n`);
  assert.ok(checkpoint.replied);
  assert.deepEqual(checkpoint.checkpoint, {
    through: staged.length, sequence: staged.length, manifest: hash('staged-text-v1\n' + lines.join('')),
  });
  t.diagnostic('The private checkpoint matched saved text and history after discard and upload recovery across process restarts.');

  const sessionPath = path + '/sessions/' + staged[0].session_id;
  const snapshot = () => relay.requestAsInstallation(sessionPath + '/snapshot');
  const activationRequests = () => relay.requests.filter(({ path }) => path === sessionPath + '/activation');
  await phase('release-activation-cancel');
  assert.deepEqual(activationRequests(), []);
  assert.equal((await snapshot()).status, 404);

  relay.dropActivationReply(true);
  await phase('release-activation-lost');
  const interrupted = activationRequests().filter(({ method }) => method === 'POST');
  assert.ok(interrupted.length > 0 && interrupted.every(({ interrupted, status }) => interrupted === 'after-commit' && status === 200));
  const [committedActivation] = interrupted;
  assert.deepEqual(committedActivation.confirmation, checkpoint.checkpoint);
  assert.match(committedActivation.activation.cursor, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(committedActivation.activation, {
    state: 'active', ...checkpoint.checkpoint, cursor: committedActivation.activation.cursor,
  });

  relay.dropActivationReply(false);
  await phase('release-activation-restart');
  assert.equal(activationRequests().filter(({ method }) => method === 'POST').length, interrupted.length);
  const reopened = activationRequests().at(-1);
  assert.equal(reopened.method, 'GET');
  assert.equal(reopened.replied, true);
  assert.deepEqual(reopened.activation, committedActivation.activation);
  assert.deepEqual(rows(), staged);

  const published = await snapshot();
  assert.equal(published.status, 200);
  const accepted = await published.json();
  assert.equal(accepted.cursor, committedActivation.activation.cursor);
  const acceptedNotes = [...latest].filter(([, part]) => part !== null).map(([id, part]) => ({
    noteId: id, text: JSON.parse(part).text, revision: 1, migration: JSON.parse(part),
  }));
  assert.deepEqual(accepted.notes.sort(byNoteId), acceptedNotes.sort(byNoteId));
  assert.deepEqual(accepted.retired, [{ noteId: 'release-delete-note', revision: 1, deleted: true }]);
  t.diagnostic('The active snapshot preserved the verified history and retired ID after Android reconciled the lost reply.');

  const liveRequests = () => batches().filter(({ path }) => path === sessionPath + '/live-batches');
  relay.interruptBatches('after-commit');
  await phase('release-live-lost');
  const lostLive = liveRequests().findLast(({ status, interrupted }) => status === 200 && interrupted === 'after-commit');
  assert.ok(lostLive, batchOutcomes());
  const written = rows();
  assert.equal(written.length, staged.length + 1);
  assert.equal(written.at(-1).request_body, lostLive.batch);

  relay.interruptBatches(undefined);
  await phase('release-live-retry');
  const retried = liveRequests().at(-1);
  assert.ok(retried.replied && retried.status === 200);
  assert.equal(retried.batch, lostLive.batch);
  assert.deepEqual(rows(), written);
  const changes = () => relay.requestAsInstallation(`${sessionPath}/changes?after=${accepted.cursor}`);
  const updated = await changes();
  assert.equal(updated.status, 200);
  const livePage = await updated.json();
  const liveNote = JSON.parse(JSON.parse(retried.batch).part);
  assert.equal(liveNote.text, 'Saved after the activation response was lost.');
  assert.deepEqual(livePage.changes, [{ noteId: liveNote.id, text: liveNote.text, revision: 1, migration: liveNote }]);
  assert.notEqual(livePage.cursor, accepted.cursor);
  assert.equal(livePage.more, false);

  relay.interruptBatches('after-commit');
  relay.dropStopReply(true);
  await phase('release-return-lost');
  const rollback = relay.requests.findLast(({ stop }) => stop?.state === 'rolled_back');
  assert.ok(rollback && rollback.status === 200 && rollback.interrupted === 'after-commit');
  const rollbackRows = rows();
  assert.equal(rollbackRows.length, written.length + 1);
  assert.equal(rollback.stop.through, rollbackRows.at(-1).batch_number);
  assert.equal(JSON.parse(JSON.parse(rollbackRows.at(-1).request_body).part).text,
    'Saved before the interrupted return to local use.');
  assert.equal((await snapshot()).ok, false);
  assert.equal((await changes()).ok, false);
  const feed = () => sql("SELECT sequence, cursor, note_id, text FROM fixture_feed WHERE journal = 'release-rehearsal-staged' ORDER BY sequence");
  const rolledBackFeed = feed();
  assert.equal(rolledBackFeed.at(-1).cursor, rollback.stop.cursor);

  relay.interruptBatches(undefined);
  relay.dropStopReply(false);
  const restarting = relay.requests.length;
  await phase('release-return-restart');
  const recovered = relay.requests.slice(restarting);
  assert.ok(recovered.some(({ method, path, status, replied }) =>
    method === 'GET' && path === sessionPath + '/finish' && status === 200 && replied));
  assert.ok(recovered.some(({ method, path, status, replied }) =>
    method === 'POST' && path === sessionPath + '/reconcile' && status === 200 && replied));
  assert.ok(recovered.every(({ path }) => path !== sessionPath + '/rollback'));

  const localOnly = relay.requests.length;
  await phase('release-local-save');
  assert.deepEqual(relay.requests.slice(localOnly), []);
  assert.deepEqual(rows(), rollbackRows);
  assert.deepEqual(feed(), rolledBackFeed);
  t.diagnostic('Android retried the same live bytes, reconciled a durable rollback receipt, and kept later saves local.');
});

const byNoteId = (a, b) => a.noteId.localeCompare(b.noteId);

function readBrowserUrl(stream) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', function read(chunk) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      const prefix = 'INSTRUMENTATION_STATUS: fixture_browser_url=';
      const line = lines.find((value) => value.startsWith(prefix));
      if (line) {
        stream.removeListener('data', read);
        resolve(line.slice(prefix.length));
      }
    });
    stream.once('end', () => reject(new Error('Android did not open the owner sign-in form')));
  });
}

function adb(...args) {
  return run('adb', ['-s', serial, ...args], { timeout: 30_000 });
}

function shell(...args) {
  const command = args.map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
  return run('adb', ['-s', serial, 'shell', command], { timeout: 120_000, maxBuffer: 1024 * 1024 });
}
