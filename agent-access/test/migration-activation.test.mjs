import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';
import { startStagingWorker } from './staging-worker.mjs';

const overlappingId = '10000000-0000-4000-8000-000000000022';
const date = Date.parse('2026-12-01T10:00:00Z');
const period = { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
const scope = { from: '2026-12-01', to: '2026-12-02', time_zone: 'Europe/Zagreb', time_field: 'created_at' };
const digest = (text) => createHash('sha256').update(text).digest('hex');
const sqlString = (value) => "'" + value.replaceAll("'", "''") + "'";

test('verified activation fences legacy copies, publishes one snapshot, and resumes an ordered live feed', { timeout: 180000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true, entrypoint: 'test/fixtures/staging-activation-race.ts' });
  const session = randomUUID();
  const address = `/v1/staging-fixture/${session}`;
  function request(path, key, value, method = value === undefined ? 'GET' : 'POST') {
    return fetch(worker.origin + path, {
      method,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
  }
  const stage = (operation, value) => request(`${address}/${operation}`, worker.stageKey, value);
  const fixed = (path, key = worker.fixtureKey) => request(`/v1/fixture${path}`, key);
  const sql = (binding, command) => JSON.parse(worker.wrangle('d1', 'execute', binding, '--json', '--command', command))
    .flatMap((step) => step.results);
  const registration = await registerClient(worker.origin);
  const synced = await authorize(t, worker, registration, 'notes:synced-query');
  const legacy = await authorize(t, worker, registration, 'notes:read');
  const note = {
    id: overlappingId, text: '🌱 e\u0301\n雪', formatting: '[["b",0,2]]', created_at_ms: date,
    updated_at_ms: date + 500, legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
    history: [
      { sequence: 1, group_id: 1, at_ms: date + 250, kind: 'insert', offset_utf16: 0, removed: '', inserted: '🌱 e\u0301\n', gap_ms: 3000 },
      { sequence: 2, group_id: 1, at_ms: date + 500, kind: 'insert', offset_utf16: 6, removed: '', inserted: '雪', gap_ms: 3000 },
    ],
  };
  const cleared = { ...note, id: 'fixture-cleared', text: '', formatting: '[]', history: [...note.history,
    { sequence: 3, group_id: 2, at_ms: date + 750, kind: 'delete', offset_utf16: 0, removed: note.text, inserted: '', gap_ms: 3000 }],
    updated_at_ms: date + 750,
  };
  const restored = { ...note, id: 'fixture-legacy', text: 'Legacy save time with an unknown edit time', formatting: '[]',
    legacy_saved_time: true, zone_id_at_capture: 'Asia/Kathmandu',
    history: [{ sequence: 1, group_id: 1, at_ms: date + 500, kind: 'baseline', offset_utf16: 0,
      removed: '', inserted: 'Legacy save time with an unknown edit time', gap_ms: null }],
  };
  function batch(number, sequence, id, payload, offset = 0, final = true) {
    return { number, sequence, noteId: id, offset, part: payload, final };
  }
  async function send(operation, value, outcome = {}) {
    const response = await stage(operation, value);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { acknowledged: value.number, ...outcome });
  }
  const first = batch(1, 1, note.id, JSON.stringify(note));
  const second = batch(2, 2, cleared.id, JSON.stringify(cleared));
  const third = batch(3, 3, restored.id, JSON.stringify(restored));
  const fourth = batch(4, 4, 'fixture-deleted', null);
  for (const value of [first, second, third, fourth]) await send('batches', value);
  const checkpoint = {
    through: 4, sequence: 4,
    manifest: digest(`staged-text-v1\nnote ${note.id} ${digest(first.part)}\nnote ${cleared.id} ${digest(second.part)}\ndeleted fixture-deleted\nnote ${restored.id} ${digest(third.part)}\n`),
  };
  assert.deepEqual(await (await stage('checkpoint?through=4')).json(), checkpoint);
  const privateState = async () => {
    assert.equal((await fixed(`/notes/${note.id}`)).status, 404);
    assert.equal((await fixed('/snapshot', worker.otherKey)).status, 404);
    assert.equal((await fixed('/changes')).status, 404);
    assert.equal((await request(`${address}/checkpoint?through=4`, worker.fixtureKey)).status, 401);
    assert.equal((await request(`${address}/activation`, synced.tokens.access_token)).status, 401);
  };
  await privateState();
  const preQuery = onlyText(await synced.call('request_synced_notes', scope));
  assert.equal((await submitApproval(preQuery.approval_url, { decision: 'review', code: worker.ownerCode })).status, 409);
  assert.equal((await synced.call('list_synced_notes', { execution_id: preQuery.execution_id })).isError, true);
  const selected = await legacy.call('list_shared_notes', period);
  const legacyCopy = selected.structuredContent.notes[0];
  assert.equal(legacyCopy.preview, 'Legacy selected copy.');
  const publishedId = 'phone-fixture-extra-selected-copy';
  const share = (text) => request('/sharing/notes', worker.ownerCode, { notes: [{ id: publishedId,
    created_at_ms: date, edited_at_ms: null, legacy_saved_at_ms: null, capture_zone: 'Europe/Zagreb', body: text }] }, 'PUT');
  assert.equal((await share('Legacy publication before cutover')).status, 204);

  for (const bad of [null, { ...first, part: JSON.stringify({ ...note, text: 'Changed at the same ID' }) },
    { ...first, noteId: 'fixture-substitute', part: JSON.stringify({ ...note, id: 'fixture-substitute' }) }]) {
    const target = `WHERE session_id = '${session}' AND batch_number = 1`;
    if (bad) sql('STAGE', `UPDATE staged_text_batches SET request_body = ${sqlString(JSON.stringify(bad))} ${target}`);
    else sql('STAGE', `DELETE FROM staged_text_batches ${target}`);
    const rejected = await stage('activation', checkpoint);
    assert.deepEqual(await rejected.json(), { error: 'checkpoint_changed' });
    assert.equal(rejected.status, 409);
    assert.deepEqual(await (await stage('activation')).json(), { state: 'staged' });
    await privateState();
    assert.equal((await legacy.call('list_shared_notes', period)).structuredContent.notes.length, 2);
    sql('STAGE', `INSERT INTO staged_text_batches VALUES ('${session}', 1, ${sqlString(JSON.stringify(first))})
      ON CONFLICT (session_id,batch_number) DO UPDATE SET request_body = excluded.request_body`);
  }

  sql('NOTES', 'DELETE FROM synced_fixture_legacy_state WHERE id = 1');
  const noFence = await stage('activation', checkpoint);
  assert.equal(noFence.status, 503);
  assert.deepEqual(await noFence.json(), { error: 'legacy_fence_unavailable' });
  assert.deepEqual(await (await stage('activation')).json(), { ...checkpoint, state: 'prepared', cursor: null });
  await privateState();
  sql('NOTES', 'INSERT INTO synced_fixture_legacy_state (id, suspended) VALUES (1, 0)');

  // Force a failure in the promotion transaction after NOTES has closed its selected-copy paths.
  sql('STAGE', `CREATE TRIGGER test_interrupt_promotion BEFORE INSERT ON fixture_feed_floor
    BEGIN SELECT RAISE(ABORT, 'fixture promotion interrupted'); END`);
  const failed = await stage('activation', checkpoint);
  assert.equal(failed.status, 500);
  assert.deepEqual(await (await stage('activation')).json(), { ...checkpoint, state: 'prepared', cursor: null });
  assert.deepEqual(sql('STAGE', 'SELECT note_id FROM operations'), []);
  await privateState();
  const deniedPublication = await share('Rejected after the legacy fence');
  assert.equal(deniedPublication.status, 403);
  assert.equal((await legacy.call('list_shared_notes', period)).isError, true);
  assert.equal((await legacy.call('get_shared_note', { note_id: legacyCopy.id })).isError, true);
  assert.equal((await stage('batches', batch(5, 5, note.id, first.part))).status, 409);
  sql('STAGE', 'DROP TRIGGER test_interrupt_promotion');

  const replies = await Promise.all([stage('activation', checkpoint), stage('activation', checkpoint)]);
  assert.deepEqual(replies.map((response) => response.status), [200, 200]);
  const [active, repeated] = await Promise.all(replies.map((response) => response.json()));
  assert.deepEqual(active, { ...checkpoint, state: 'active', cursor: repeated.cursor });
  assert.deepEqual(await (await stage('activation')).json(), active);
  const confirmed = await (await fixed('/snapshot', worker.otherKey)).json();
  assert.deepEqual(confirmed, {
    notes: [note, cleared, restored].map((migration) => ({ migration, noteId: migration.id, revision: 1, text: migration.text })),
    retired: [{ noteId: 'fixture-deleted', revision: 1, deleted: true }],
    cursor: active.cursor,
  });
  assert.equal((await fixed(`/notes/${note.id}`, null)).status, 401);
  assert.equal((await fixed(`/notes/${note.id}`, legacy.tokens.access_token)).status, 401);
  assert.equal((await request('/v1/fixture/operations', worker.otherKey, {})).status, 403);
  const empty = { changes: [], cursor: active.cursor, more: false };
  assert.deepEqual(await (await fixed(`/changes?after=${active.cursor}`, worker.otherKey)).json(), empty);

  const pending = onlyText(await synced.call('request_synced_notes', scope));
  const review = await submitApproval(pending.approval_url, { decision: 'review', code: worker.ownerCode });
  const proof = (await review.text()).match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(proof);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'approve', proof })).status, 200);
  const listing = onlyText(await synced.call('list_synced_notes', { execution_id: pending.execution_id }));
  const detail = onlyText(await synced.call('get_synced_notes', { execution_id: pending.execution_id,
    refs: listing.notes.map(({ ref }) => ref), include_metadata: true }));
  assert.deepEqual(new Set(detail.notes.map(({ text }) => text)), new Set([note.text, cleared.text, restored.text]));
  assert.equal(detail.notes.find(({ text }) => text === restored.text).edited_at, null);
  assert.deepEqual(sql('NOTES', 'SELECT body FROM shared_notes ORDER BY id'),
    [{ body: 'Legacy selected copy.' }, { body: 'Legacy publication before cutover' }]);
  assert.equal((await request('/sharing/notes/' + publishedId, worker.ownerCode, undefined, 'DELETE')).status, 204);
  assert.equal(sql('NOTES', 'SELECT body FROM shared_notes').length, 1);

  const later = { ...note, text: note.text + '!', updated_at_ms: date + 1000, history: [...note.history, {
    sequence: 3, group_id: 1, at_ms: date + 1000, kind: 'insert', offset_utf16: note.text.length, removed: '', inserted: '!', gap_ms: 3000,
  }] };
  const payload = JSON.stringify(later);
  const beginning = batch(5, 5, note.id, payload.slice(0, 150), 0, false);
  const ending = batch(6, 5, note.id, payload.slice(150), 150, true);
  await send('live-batches', beginning);
  assert.deepEqual(await (await fixed(`/changes?after=${active.cursor}`, worker.otherKey)).json(), empty);
  await Promise.all([send('live-batches', ending), send('live-batches', ending)]);
  assert.equal((await stage('live-batches', { ...ending, part: ending.part + ' ' })).status, 409);
  const advanced = await (await fixed(`/changes?after=${active.cursor}&limit=1`, worker.otherKey)).json();
  assert.deepEqual(advanced.changes, [{ noteId: note.id, revision: 2, text: later.text, migration: later }]);
  assert.notEqual(advanced.cursor, active.cursor);
  assert.equal(advanced.more, false);
  assert.deepEqual(await (await fixed(`/changes?after=${advanced.cursor}`, worker.otherKey)).json(),
    { changes: [], cursor: advanced.cursor, more: false });

  // A stale local save can keep its recovery payload but cannot restore an accepted retired ID.
  await send('live-batches', batch(7, 6, note.id, null));
  assert.equal((await fixed(`/notes/${note.id}`)).status, 404);
  const stale = batch(8, 7, note.id, payload);
  await send('live-batches', stale, { deletedRevision: 3 });
  await send('live-batches', stale, { deletedRevision: 3 });
  assert.equal((await fixed(`/notes/${note.id}`)).status, 404);
  assert.deepEqual(sql('STAGE', `SELECT accepted, deleted_revision, migration_first_batch, migration_last_batch FROM operations
    WHERE note_id = '${note.id}' AND accepted = 0`),
  [{ accepted: 0, deleted_revision: 3, migration_first_batch: 8, migration_last_batch: 8 }]);
  const previous = onlyText(await synced.call('list_synced_notes', { execution_id: pending.execution_id }));
  assert.equal(previous.notes.some(({ preview }) => preview === note.text), false);
  await send('live-batches', batch(9, 8, cleared.id, JSON.stringify(cleared)));
  const subsequent = await (await fixed(`/changes?after=${advanced.cursor}`, worker.otherKey)).json();
  assert.deepEqual(subsequent.changes, [
    { noteId: note.id, revision: 3, deleted: true },
    { noteId: cleared.id, revision: 2, text: '', migration: cleared },
  ]);

  const approval = onlyText(await synced.call('request_synced_notes', scope));
  const reviewed = await submitApproval(approval.approval_url, { decision: 'review', code: worker.ownerCode });
  const rollbackProof = (await reviewed.text()).match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(rollbackProof);
  assert.equal((await submitApproval(approval.approval_url, { decision: 'approve', proof: rollbackProof })).status, 200);
  const openExecution = onlyText(await synced.call('list_synced_notes', { execution_id: approval.execution_id }));
  assert.ok(openExecution.notes.length > 0);

  sql('STAGE', 'CREATE TABLE test_activation_delay (mode TEXT PRIMARY KEY, released INTEGER NOT NULL)');
  const delayedRead = fetch(worker.origin + '/v1/fixture/snapshot', {
    headers: { Authorization: `Bearer ${worker.fixtureKey}`, 'X-Test-Delay': 'fragments' },
  });
  await waitForDelay(worker, 'fragments');
  // The phone loses this reply, retains its last request and asks about that identity after reopening.
  await (await stage('rollback', {})).body.cancel();
  const rolledBack = { state: 'rolled_back', through: 9, cursor: subsequent.cursor };
  assert.deepEqual(await (await stage('finish')).json(), rolledBack);
  assert.deepEqual(await (await stage('rollback', {})).json(), rolledBack);
  sql('STAGE', 'UPDATE test_activation_delay SET released = 1');
  const withheld = await delayedRead;
  assert.equal(withheld.status, 404);
  assert.deepEqual(await withheld.json(), { error: 'not_found' });
  assert.equal((await stage('cancel', {})).status, 409);
  assert.equal((await stage('activation', checkpoint)).status, 409);
  assert.equal((await stage('live-batches', stale)).status, 409);
  const pendingWrite = batch(10, 9, cleared.id, JSON.stringify(cleared));
  assert.equal((await stage('live-batches', pendingWrite)).status, 409);
  const receipt = (value) => stage('reconcile', { number: value.number, digest: digest(JSON.stringify(value)) });
  assert.deepEqual(await (await receipt(stale)).json(), { acknowledged: stale.number, deletedRevision: 3 });
  assert.deepEqual(await (await receipt(pendingWrite)).json(), { committed: false });
  assert.equal((await receipt({ ...stale, part: stale.part + ' ' })).status, 409);
  assert.equal((await fixed('/snapshot')).status, 404);
  assert.equal((await fixed(`/changes?after=${active.cursor}`)).status, 404);
  assert.equal((await synced.call('list_synced_notes', { execution_id: approval.execution_id })).isError, true);
  assert.equal((await synced.call('get_synced_notes', { execution_id: approval.execution_id,
    refs: [openExecution.notes[0].ref] })).isError, true);
  assert.equal((await legacy.call('list_shared_notes', period)).isError, true);
  assert.equal((await share('Legacy stays closed')).status, 403);
  assert.deepEqual(sql('STAGE', `SELECT count(*) AS records, max(migration_last_batch) AS last_batch FROM operations
    WHERE journal = 'synthetic-walk'`), [{ records: 8, last_batch: 9 }]);
});

test('a delayed promotion cannot reopen the accepted fixture after rollback', { timeout: 120000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true, entrypoint: 'test/fixtures/staging-activation-race.ts' });
  const path = worker.origin + '/v1/staging-fixture/' + randomUUID();
  const post = (operation, body, mode) => fetch(`${path}/${operation}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${worker.stageKey}`, ...(mode ? { 'X-Test-Delay': mode } : {}) },
    body: JSON.stringify(body),
  });
  const note = {
    id: 'fixture-race', text: 'Walked after lunch', formatting: '[]', created_at_ms: date, updated_at_ms: date,
    legacy_saved_time: true, zone_id_at_capture: 'Europe/Zagreb',
    history: [{ sequence: 1, group_id: 1, at_ms: date, kind: 'baseline', offset_utf16: 0,
      removed: '', inserted: 'Walked after lunch', gap_ms: null }],
  };
  const part = JSON.stringify(note);
  const checkpoint = { through: 1, sequence: 1, manifest: digest(`staged-text-v1\nnote ${note.id} ${digest(part)}\n`) };
  assert.equal((await post('batches', { number: 1, sequence: 1, noteId: note.id, offset: 0, part, final: true })).status, 200);
  worker.wrangle('d1', 'execute', 'STAGE', '--command',
    'CREATE TABLE test_activation_delay (mode TEXT PRIMARY KEY, released INTEGER NOT NULL)');

  // The first request has sealed the intent and read the separate legacy fence.
  const delayed = post('activation', checkpoint, 'notes');
  await waitForDelay(worker, 'notes');
  assert.equal((await post('activation', checkpoint)).status, 200);
  assert.equal((await post('rollback', {})).status, 200);
  worker.wrangle('d1', 'execute', 'STAGE', '--command', 'UPDATE test_activation_delay SET released = 1');
  assert.equal((await delayed).status, 409);
  assert.equal((await fetch(worker.origin + '/v1/fixture/snapshot', {
    headers: { Authorization: `Bearer ${worker.fixtureKey}` },
  })).status, 404);
});

async function waitForDelay(worker, mode) {
  const url = worker.origin + '/test/stage-delay/' + mode;
  for (let attempt = 0; attempt < 100; attempt++) {
    const gate = await fetch(url);
    if (gate.ok) return;
    await delay(100);
  }
  assert.fail(`The ${mode} boundary did not pause`);
}

test('upgrading a partly uploaded v1 stage preserves and activates history larger than a D1 row', { timeout: 180000 }, async (t) => {
  const session = randomUUID();
  const id = 'fixture-long-history';
  const revisions = ['A', 'B', 'C', 'D'].map((letter) => letter.repeat(448 * 1024));
  const history = revisions.map((text, index) => ({
    sequence: index + 1, group_id: index + 1, at_ms: date + 10_000 * index,
    kind: index === 0 ? 'insert' : 'replace', offset_utf16: 0,
    removed: revisions[index - 1] ?? '', inserted: text, gap_ms: 3000,
  }));
  function note(index) {
    return {
      id, text: revisions[index], formatting: '[]', created_at_ms: date, updated_at_ms: history[index].at_ms,
      legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb', history: history.slice(0, index + 1),
    };
  }
  function parts(payload, sequence, after) {
    const batches = [];
    for (let offset = 0; offset < payload.length; offset += 16 * 1024) {
      const part = payload.slice(offset, offset + 16 * 1024);
      batches.push({ number: after + batches.length + 1, sequence, noteId: id, offset, part, final: offset + part.length === payload.length });
    }
    return batches;
  }
  const starting = JSON.stringify(note(2));
  const updated = JSON.stringify(note(3));
  assert.ok(Buffer.byteLength(starting) > 2 * 1024 * 1024 && Buffer.byteLength(updated) > Buffer.byteLength(starting));
  const stage = parts(starting, 1, 0);
  const old = JSON.stringify(stage[0]);
  const worker = await startStagingWorker(t, { activation: true, previousStage:
    `INSERT INTO staged_text_batches VALUES ('${session}', 1, ${sqlString(old)})`,
  });
  const sql = (command) => JSON.parse(worker.wrangle('d1', 'execute', 'STAGE', '--json', '--command', command))
    .flatMap((step) => step.results);
  assert.deepEqual(sql("SELECT name FROM d1_migrations WHERE name IN ('0001_staged_text_batches.sql', '0005_verified_activation.sql') ORDER BY id"),
    [{ name: '0001_staged_text_batches.sql' }, { name: '0005_verified_activation.sql' }]);
  assert.deepEqual(sql('SELECT request_body FROM staged_text_batches'), [{ request_body: old }]);
  const address = worker.origin + '/v1/staging-fixture/' + session;
  const withKey = (key) => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' });
  const write = (route, payload) => fetch(address + route, {
    method: 'POST', headers: withKey(worker.stageKey), body: JSON.stringify(payload),
  });
  async function send(route, batches) {
    for (const batch of batches) {
      const response = await write(route, batch);
      if (!response.ok) assert.fail(`Batch ${batch.number} returned HTTP ${response.status} ${await response.text()}`);
      assert.deepEqual(await response.json(), { acknowledged: batch.number });
    }
  }
  const incomplete = await fetch(address + '/checkpoint?through=1', { headers: withKey(worker.stageKey) });
  assert.equal(incomplete.status, 409);
  await send('/batches', stage); // Replays v1's existing first batch, then resumes from it.
  const checkpoint = {
    through: stage.length, sequence: 1, manifest: digest(`staged-text-v1\nnote ${id} ${digest(starting)}\n`),
  };
  assert.deepEqual(await (await fetch(address + `/checkpoint?through=${stage.length}`,
    { headers: withKey(worker.stageKey) })).json(), checkpoint);
  const activated = await write('/activation', checkpoint);
  assert.equal(activated.status, 200);
  const active = await activated.json();
  assert.equal(active.state, 'active');
  const read = (path) => fetch(worker.origin + '/v1/fixture' + path, { headers: withKey(worker.otherKey) });
  const snapshot = await (await read('/snapshot')).json();
  assert.equal(snapshot.cursor, active.cursor);
  assert.deepEqual(snapshot.notes, [{ noteId: id, text: revisions[2], revision: 1, migration: note(2) }]);
  const live = parts(updated, 2, stage.length);
  await send('/live-batches', live);
  await send('/live-batches', [live.at(-1)]);
  const changes = await (await read(`/changes?after=${active.cursor}`)).json();
  assert.deepEqual(changes.changes, [{ noteId: id, text: revisions[3], revision: 2, migration: note(3) }]);
  assert.deepEqual(await (await read(`/notes/${id}`)).json(), changes.changes[0]);
  assert.deepEqual(sql(`SELECT revision FROM fixture_feed WHERE journal = 'synthetic-walk'`), [{ revision: 2 }]);
});

test('authorized snapshot and a full ordered feed page preserve many immutable note payloads', { timeout: 120000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true, entrypoint: 'test/fixtures/staging-activation-race.ts' });
  const session = worker.origin + '/v1/staging-fixture/' + randomUUID();
  const post = (path, body) => fetch(session + path, { method: 'POST',
    headers: { Authorization: `Bearer ${worker.stageKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const ordinary = (path) => fetch(worker.origin + '/v1/fixture' + path,
    { headers: { Authorization: `Bearer ${worker.otherKey}` } });
  function note(index, previous) {
    const id = 'fixture-' + String(index).padStart(3, '0');
    const text = previous ? previous.text + ' next' : `Synthetic note ${index}`;
    return {
      id, text, formatting: '[]', created_at_ms: date, updated_at_ms: previous ? date + 100 : date,
      legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb', history: previous ? [...previous.history, {
        sequence: 2, group_id: 1, at_ms: date + 100, kind: 'insert', offset_utf16: previous.text.length,
        removed: '', inserted: ' next', gap_ms: 3000,
      }] : [{ sequence: 1, group_id: 1, at_ms: date, kind: 'insert', offset_utf16: 0,
        removed: '', inserted: text, gap_ms: 3000 }],
    };
  }
  async function send(path, number, item) {
    const response = await post(path, { number, sequence: number, noteId: item.id, offset: 0, part: JSON.stringify(item), final: true });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { acknowledged: number });
  }
  const initial = Array.from({ length: 105 }, (_, index) => note(index));
  for (const [index, item] of initial.entries()) await send('/batches', index + 1, item);
  const manifest = digest('staged-text-v1\n' + initial.map((item) => `note ${item.id} ${digest(JSON.stringify(item))}\n`).join(''));
  const activated = await post('/activation', { through: initial.length, sequence: initial.length, manifest });
  assert.equal(activated.status, 200);
  const { cursor } = await activated.json();
  const changed = initial.slice(0, 101).map((current, index) => note(index, current));
  const sql = (command) => worker.wrangle('d1', 'execute', 'STAGE', '--command', command);
  sql('CREATE TABLE test_activation_delay (mode TEXT PRIMARY KEY, released INTEGER NOT NULL)');
  const reading = fetch(worker.origin + '/v1/fixture/snapshot', {
    headers: { Authorization: `Bearer ${worker.otherKey}`, 'X-Test-Delay': 'fragments' },
  });
  try {
    await waitForDelay(worker, 'fragments');
    for (const [index, item] of changed.entries()) await send('/live-batches', initial.length + index + 1, item);
  } finally {
    sql('UPDATE test_activation_delay SET released = 1');
  }
  const snapshotResponse = await reading;
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.cursor, cursor);
  const versions = (items, revision) => items.map((migration) => ({
    noteId: migration.id, revision, text: migration.text, migration,
  }));
  assert.deepEqual(snapshot.notes, versions(initial, 1));
  assert.deepEqual(snapshot.retired, []);

  const page = await (await ordinary(`/changes?after=${cursor}&limit=100`)).json();
  assert.deepEqual(page.changes, versions(changed.slice(0, 100), 2));
  assert.equal(page.more, true);
  const remaining = await (await ordinary(`/changes?after=${page.cursor}&limit=100`)).json();
  assert.deepEqual(remaining.changes, versions(changed.slice(100), 2));
  assert.equal(remaining.more, false);
});
