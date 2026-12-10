import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { openSqliteD1 } from './sqlite-d1.mjs';

// Worker imports omit the extension. Resolve them inside this test process so
// Node can run the checked-in TypeScript directly.
const workerSrc = new URL('../src/', import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(workerSrc) && specifier.startsWith('./') && !extname(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
const [
  { readAcceptedChanges, readAcceptedSnapshot },
  { closeLegacyCopies, legacyState },
  { promoteActivation, sealActivation, selectActivation },
  { releaseStage, releaseStagingPath },
  { releaseSyncLifecycle },
  { ownerId },
  { digest, readStage },
  queryStore,
] = await Promise.all([
  import('../src/accepted-journal.ts'),
  import('../src/legacy-copy-cutover.ts'),
  import('../src/migration-activation.ts'),
  import('../src/release-staging.ts'),
  import('../src/release-sync-lifecycle.ts'),
  import('../src/owner-auth.ts'),
  import('../src/staging-protocol.ts'),
  import('../src/synced-query-store.ts'),
]);
loader.deregister();

const syncMigrations = new URL('../fixture-migrations/', import.meta.url);
const notesMigrations = new URL('../migrations/', import.meta.url);
const journal = 'contract-journal';
const ownerCode = 'a'.repeat(64);
const credential = 'b'.repeat(64);
const connection = { id: 'contract-agent', label: 'Agent', clientName: 'Agent Client', ownerLabel: 'Owner label' };
const origin = 'https://contract.example';
const legacyObjects = [
  { type: 'trigger', name: 'replacement_batch_keep_delete' },
  { type: 'trigger', name: 'replacement_batch_keep_insert' },
  { type: 'trigger', name: 'replacement_batch_keep_update' },
  { type: 'table', name: 'replacement_installations' },
  { type: 'index', name: 'replacement_request_expiry' },
  { type: 'table', name: 'replacement_requests' },
];

function openDb(t) {
  const db = openSqliteD1();
  t.after(() => db.close());
  return db;
}

function syncDb(t, options) {
  const db = openDb(t);
  db.migrate(syncMigrations, options);
  return db;
}

async function stageInstallation(db) {
  const auth = { journal, session: randomUUID(), credentialHash: await digest(credential), owner: await ownerId(ownerCode) };
  await db.batch([
    db.prepare('INSERT INTO synced_fixture_journals (journal, active) VALUES (?, 0)').bind(journal),
    db.prepare(`INSERT INTO release_stage_installations
      (journal, installation_id, session_id, owner, attempt_hash, credential_hash) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(journal, randomUUID(), auth.session, auth.owner, 'attempt-hash', auth.credentialHash),
  ]);
  return auth;
}

function notePayload(id, text) {
  return {
    id, text, formatting: '[["b",0,4]]', created_at_ms: 1200, updated_at_ms: 1500,
    legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb',
    history: [{ sequence: 1, group_id: 1, at_ms: 1200, kind: 'baseline', offset_utf16: 0,
      removed: '', inserted: text, gap_ms: null }],
  };
}

function batchBody(number, sequence, noteId, part, { final = true, offset = 0, baseRevision } = {}) {
  return JSON.stringify({ number, sequence, noteId, offset, part, final, baseRevision });
}

function stagedBatch(db, session, number, body) {
  return db.prepare('INSERT INTO staged_text_batches (session_id, batch_number, request_body) VALUES (?, ?, ?)')
    .bind(session, number, body);
}

async function activate(db, auth, through) {
  const stage = await readStage(db, auth.session, through, true);
  assert.ok(stage);
  await sealActivation(db, journal, auth.session, stage, auth);
  await promoteActivation(db, journal, auth.session);
  const activation = await selectActivation(db, journal).first();
  assert.equal(activation?.active, 1);
  return activation;
}

function callLifecycle(db, auth, action, body) {
  const request = new Request(`${origin}/${action}`, { method: body === undefined ? 'GET' : 'POST', body });
  return releaseSyncLifecycle(request, db, auth, action);
}

function readReleaseJournal(db, notes, auth, action) {
  const request = new Request(`${origin}${releaseStagingPath}/sessions/${auth.session}/${action}`, {
    headers: { Authorization: `Bearer ${credential}` },
  });
  return releaseStage(request, db, notes, journal, ownerCode);
}

async function assertReply(response, status, body) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), body);
}

async function replacementObjects(db) {
  const { results } = await db.prepare("SELECT type, name FROM sqlite_schema WHERE name GLOB 'replacement_*' ORDER BY name").all();
  return results;
}

test('replays every RELEASE_SYNC and NOTES migration and matches the D1 batch contract', async (t) => {
  const db = openDb(t);
  const notes = openDb(t);
  const versions = (files) => files.map((file) => Number(file.slice(0, 4)));
  assert.deepEqual(versions(db.migrate(syncMigrations)), Array.from({ length: 12 }, (_, index) => index + 1));
  assert.deepEqual(versions(notes.migrate(notesMigrations)), [1, 2]);
  assert.deepEqual(await replacementObjects(db), []);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  assert.deepEqual((await notes.prepare('PRAGMA foreign_key_check').all()).results, []);

  const addNote = notes.prepare(`INSERT INTO shared_notes (id, created_at_ms, capture_zone, body)
    VALUES (?1, ?2, 'UTC', ?3) RETURNING id, created_at_ms`);
  await assert.rejects(notes.batch([
    addNote.bind('selected', 1200, 'Selected text'),
    addNote.bind('invalid', -1, 'Negative timestamp'),
  ]), /CHECK constraint failed/);
  assert.equal(await notes.prepare('SELECT count(*) AS count FROM shared_notes').first('count'), 0);

  const [added, read] = await notes.batch([
    addNote.bind('selected', 1200, 'Selected text'),
    notes.prepare('SELECT body FROM shared_notes WHERE id = ?').bind('selected'),
  ]);
  assert.deepEqual(added.results, [{ id: 'selected', created_at_ms: 1200 }]);
  assert.equal(added.meta.changes, 1);
  assert.deepEqual(read.results, [{ body: 'Selected text' }]);
  assert.equal(read.meta.changes, 0);
  assert.equal(await legacyState(notes).first('suspended'), 0);
  assert.equal(await closeLegacyCopies(notes), true);
  assert.equal(await legacyState(notes).first('suspended'), 1);
  assert.equal(await notes.prepare('SELECT body FROM shared_notes').first('body'), 'Selected text');
});

test('0012 drops replacement objects and preserves a populated journal and its active triggers', async (t) => {
  const db = syncDb(t, { through: 11 });
  const auth = await stageInstallation(db);
  const saved = notePayload('before-0012', 'Preserve staged text');
  await db.batch([
    stagedBatch(db, auth.session, 1, batchBody(1, 1, saved.id, JSON.stringify(saved))),
    stagedBatch(db, auth.session, 2, batchBody(2, 2, 'retired-0012', null)),
  ]);
  await activate(db, auth, 2);
  const input = { operationId: randomUUID(), text: 'Read through the feed', sourceCreatedAtMs: 1200, captureZone: 'UTC' };
  assert.equal((await queryStore.createSyncedNote({ db, journal }, connection, input)).status, 'created');

  await db.batch([
    db.prepare('UPDATE migration_fixture_activation SET original_phone_removed_at_ms = 2000 WHERE journal = ?').bind(journal),
    db.prepare('INSERT INTO synced_fixture_deleted_notes (journal, note_id) VALUES (?, ?)').bind(journal, 'withdrawn-0012'),
    db.prepare(`INSERT INTO synced_read_grants
      (id, owner, connection, journal, dataset, label, approved_at_ms, expires_at_ms)
      VALUES ('grant-0012', ?, ?, ?, 'synced-text', 'Agent', 1000, 2592001000)`).bind(auth.owner, connection.id, journal),
    db.prepare(`INSERT INTO replacement_requests (id, journal, installation_id, attempt_hash, expires_at_ms)
      VALUES ('request-0012', ?, 'replacement-phone', 'attempt-hash', 2000)`).bind(journal),
    db.prepare(`INSERT INTO replacement_installations
      (journal, installation_id, request_id, credential_hash, stream_id, removed_at_ms)
      VALUES (?, 'replacement-phone', 'request-0012', 'replacement-hash', 'replacement-stream', 2000)`).bind(journal),
    stagedBatch(db, 'replacement-stream', 1, batchBody(1, 1, 'old-replacement', null)),
  ]);
  const changeReplacement = db.prepare("UPDATE staged_text_batches SET request_body = '{}' WHERE session_id = 'replacement-stream'");
  await assert.rejects(changeReplacement.run(), /sealed replacement batch/);
  assert.deepEqual(await replacementObjects(db), legacyObjects);

  const retainedTables = [
    'staged_text_batches', 'staged_text_versions', 'operations', 'retired_notes',
    'synced_read_grants', 'migration_fixture_activation', 'fixture_feed', 'fixture_feed_floor',
    'synced_fixture_deleted_notes', 'synced_fixture_journals', 'release_stage_installations',
  ];
  const readRetainedRows = () => Promise.all(retainedTables.map(async (table) =>
    (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
  const before = await readRetainedRows();
  assert.ok(before.every((rows) => rows.length > 0));
  const acceptanceTrigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'record_fixture_acceptance_time'");
  const acceptanceSql = await acceptanceTrigger.first('sql');
  assert.ok(acceptanceSql);

  assert.deepEqual(db.migrate(syncMigrations, { after: 11, through: 12 }), ['0012_drop_replacement_tables.sql']);
  assert.deepEqual(await replacementObjects(db), []);
  assert.deepEqual(await readRetainedRows(), before);
  assert.equal(await acceptanceTrigger.first('sql'), acceptanceSql);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);

  const appended = await stagedBatch(db, auth.session, 3, batchBody(3, 3, 'new-batch', null)).run();
  assert.equal(appended.meta.changes, 2); // Batch row and version trigger.
  assert.equal((await changeReplacement.run()).meta.changes, 2);
  const cursor = randomUUID();
  await db.prepare(`INSERT INTO operations
    (journal, note_id, operation_id, client, incoming_text, accepted, result_revision, result_text, cursor)
    VALUES (?1, 'after-0012', ?2, 'migration', ?3, 1, 1, ?3, ?4)`)
    .bind(journal, randomUUID(), 'First accepted write after the upgrade', cursor).run();
  const acceptedAt = await db.prepare('SELECT accepted_at_ms FROM operations WHERE journal = ? AND cursor = ?')
    .bind(journal, cursor).first('accepted_at_ms');
  assert.ok(acceptedAt > 0);
  assert.equal(await db.prepare('SELECT text FROM fixture_feed WHERE journal = ? AND cursor = ?')
    .bind(journal, cursor).first('text'), 'First accepted write after the upgrade');
});

test('sealActivation fences stale or unauthorized proof and publishes only a complete seal', async (t) => {
  const db = syncDb(t);
  const auth = await stageInstallation(db);
  const saved = notePayload('before-seal', 'Private until promotion');
  const body = batchBody(1, 1, saved.id, JSON.stringify(saved));
  await stagedBatch(db, auth.session, 1, body).run();
  const staleStage = await readStage(db, auth.session, 1, true);
  assert.ok(staleStage);
  await db.prepare('UPDATE staged_text_batches SET request_body = ? WHERE session_id = ? AND batch_number = 1')
    .bind(body + ' ', auth.session).run();
  await sealActivation(db, journal, auth.session, staleStage, auth);
  assert.equal(await selectActivation(db, journal).first(), null);

  const verified = await readStage(db, auth.session, 1, true);
  assert.ok(verified);
  assert.deepEqual(verified.checkpoint, staleStage.checkpoint);
  await sealActivation(db, journal, auth.session, verified, { ...auth, owner: 'other-owner' });
  assert.equal(await selectActivation(db, journal).first(), null);

  await assert.rejects(sealActivation(db, journal, auth.session, { ...verified, notes: [...verified.notes, ...verified.notes] }, auth),
    /UNIQUE constraint failed/);
  assert.equal(await selectActivation(db, journal).first(), null);
  await sealActivation(db, journal, auth.session, verified, auth);
  const intent = await selectActivation(db, journal).first();
  assert.equal(intent?.active, 0);
  await sealActivation(db, journal, auth.session, verified, auth);
  assert.deepEqual(await selectActivation(db, journal).first(), intent);
  assert.deepEqual(await readAcceptedSnapshot(db, journal), { notes: [], retired: [], cursor: null });
  await assert.rejects(stagedBatch(db, auth.session, 2, batchBody(2, 2, 'too-late', null)).run(), /sealed migration batch/);

  await promoteActivation(db, journal, auth.session);
  await promoteActivation(db, journal, auth.session);
  assert.deepEqual(await readAcceptedSnapshot(db, journal), {
    notes: [{ noteId: saved.id, revision: 1, text: saved.text, migration: saved }], retired: [], cursor: intent.cursor,
  });
  await assert.rejects(db.prepare('DELETE FROM staged_text_batches WHERE session_id = ?').bind(auth.session).run(),
    /sealed migration batch/);
});

test('accepted-journal reconstructs fragments, pages provenance and tombstones, and distinguishes stale cursors', async (t) => {
  const db = syncDb(t);
  const auth = await stageInstallation(db);
  const saved = notePayload('migrated-note', 'A fragmented payload');
  const payload = JSON.stringify(saved);
  await db.batch([
    stagedBatch(db, auth.session, 1, batchBody(1, 1, saved.id, payload.slice(0, 50), { final: false })),
    stagedBatch(db, auth.session, 2, batchBody(2, 1, saved.id, payload.slice(50), { offset: 50 })),
    stagedBatch(db, auth.session, 3, batchBody(3, 2, 'already-retired', null)),
  ]);
  const activation = await activate(db, auth, 3);
  const migrated = { noteId: saved.id, text: saved.text, revision: 1, migration: saved };
  const retired = { noteId: 'already-retired', revision: 1, deleted: true };
  assert.deepEqual(await readAcceptedSnapshot(db, journal), { notes: [migrated], retired: [retired], cursor: activation.cursor });
  assert.deepEqual(await readAcceptedSnapshot(db, 'other-journal'), { notes: [], retired: [], cursor: null });

  const changes = (options, view) => readAcceptedChanges(db, journal, new URLSearchParams(options), view);
  assert.deepEqual(await changes({ after: activation.cursor }), { changes: [], cursor: activation.cursor, more: false });
  const stale = await db.prepare('SELECT cursor FROM operations WHERE journal = ? AND note_id = ?')
    .bind(journal, saved.id).first('cursor');
  assert.deepEqual(await changes({ after: stale }), { error: 'resync_required' });
  assert.deepEqual(await changes({}), { error: 'resync_required' });
  assert.deepEqual(await changes({ after: randomUUID() }), { error: 'invalid_cursor' });
  assert.deepEqual(await changes({ after: 'not-a-uuid' }), { error: 'invalid_cursor' });
  assert.deepEqual(await changes({ limit: '101' }), { error: 'invalid_limit' });

  const created = await queryStore.createSyncedNote({ db, journal }, connection, {
    operationId: randomUUID(), text: 'Created by agent', sourceCreatedAtMs: 1400, captureZone: 'UTC',
  });
  assert.equal(created.status, 'created');
  const { note_id: noteId, cursor } = created.note;
  const edited = await queryStore.editSyncedNote({ db, journal }, connection, {
    noteId, operationId: randomUUID(), baseRevision: 1, text: 'Edited by agent', sourceEditedAtMs: 1600,
  });
  assert.equal(edited.status, 'edited');
  const provenance = {
    connectionId: connection.id, clientName: connection.clientName, label: connection.ownerLabel,
    createdAtMs: 1400, captureZone: 'UTC',
  };
  assert.deepEqual(await changes({ after: activation.cursor, limit: '1' }), {
    changes: [{ noteId, revision: 1, text: 'Created by agent', provenance: {
      ...provenance, sourceCreatedAtMs: 1400, acceptedAtMs: created.note.accepted_at_ms,
    } }],
    cursor,
    more: true,
  });
  const editedNote = { noteId, revision: 2, text: 'Edited by agent', provenance: {
    ...provenance, editedAtMs: 1600, sourceEditedAtMs: 1600, acceptedAtMs: edited.note.accepted_at_ms,
  } };
  assert.deepEqual(await changes({ after: cursor }), { changes: [editedNote], cursor: edited.note.cursor, more: false });
  assert.deepEqual(await changes({ after: cursor }, 'summary'), {
    changes: [{ noteId, revision: 2, text: 'Edited by agent' }], cursor: edited.note.cursor, more: false,
  });
  const beforeDeletion = await readAcceptedSnapshot(db, journal);
  assert.deepEqual(beforeDeletion.notes.find((note) => note.noteId === noteId), editedNote);

  await assertReply(await callLifecycle(db, auth, 'live-batches', batchBody(4, 3, noteId, null, { baseRevision: 2 })),
    200, { acknowledged: 4 });
  const tombstone = { noteId, revision: 3, deleted: true };
  const snapshot = await readAcceptedSnapshot(db, journal);
  assert.deepEqual(snapshot.notes, [migrated]);
  assert.deepEqual(snapshot.retired, [retired, tombstone].sort((a, b) => a.noteId < b.noteId ? -1 : 1));
  assert.deepEqual(await changes({ after: edited.note.cursor }), { changes: [tombstone], cursor: snapshot.cursor, more: false });
});

test('synced query store freezes approved revisions and enforces owner, visibility, and grant fences', async (t) => {
  const db = syncDb(t);
  const target = { db, journal };
  const owner = 'query-owner';
  const otherConnection = { id: 'other-agent', label: 'Other agent' };
  const scope = { field: 'created_at', zone: 'UTC', fromMs: 1000, toMs: 2000, fromDisplay: 'from', toDisplay: 'to', wholeDays: false };
  await db.prepare('INSERT INTO synced_fixture_journals (journal, active) VALUES (?, 1)').bind(journal).run();
  const create = (text, sourceCreatedAtMs) => queryStore.createSyncedNote(target, connection, {
    operationId: randomUUID(), text, sourceCreatedAtMs, captureZone: 'UTC',
  });
  const older = await create('Older note', scope.fromMs);
  const newer = await create('Newer note', 1500);
  assert.equal(older.status, 'created');
  assert.equal(newer.status, 'created');
  assert.equal((await create('Exclusive upper bound', scope.toMs)).status, 'created');

  const pending = await queryStore.makeRequest(target, owner, connection, scope, null);
  assert.equal(pending.status, 'pending');
  assert.equal(await queryStore.ownerReview(target, 'other-owner', pending.id), null);
  assert.equal(await queryStore.ownerDecision(target, 'other-owner', pending.id, 'approved'), false);
  assert.equal(await queryStore.ownerDecision(target, owner, pending.id, 'approved'), true);

  const now = Date.now();
  const page = (cursor, client = connection) => queryStore.pageExecution(target, owner, client, pending.id, now, cursor, 1);
  await queryStore.startExecution(target, owner, connection, pending.id, now);
  const first = await page();
  assert.equal(first.request?.status, 'executed');
  assert.deepEqual(first.items.map(({ preview }) => preview), ['Newer note', 'Older note']);
  const [head, tail] = first.items;
  const read = (refs, client = connection) => queryStore.readExecution(target, owner, client, pending.id, now, refs);
  assert.equal((await page(undefined, otherConnection)).request, undefined);
  assert.equal((await read([head.ref], otherConnection)).size, 0);

  const edit = await queryStore.editSyncedNote(target, connection, {
    noteId: newer.note.note_id, operationId: randomUUID(), text: 'Changed after approval', baseRevision: 1, sourceEditedAtMs: 1700,
  });
  assert.equal(edit.status, 'edited');
  await queryStore.startExecution(target, owner, connection, pending.id, now);
  assert.equal((await read([head.ref])).get(head.ref)?.text, 'Newer note');
  await db.prepare('INSERT INTO synced_fixture_deleted_notes (journal, note_id) VALUES (?, ?)')
    .bind(journal, newer.note.note_id).run();
  assert.deepEqual((await page(head.cursor)).items, [tail]);
  assert.deepEqual([...(await read([head.ref, tail.ref])).keys()], [tail.ref]);

  const eligible = await queryStore.makeRequest(target, owner, connection, scope, queryStore.grantDeadline(now) + 60_000);
  const expires = await queryStore.grantReadAccess(target, owner, eligible.id);
  assert.ok(expires);
  const grantBacked = await queryStore.makeRequest(target, owner, connection, scope, null);
  assert.equal(grantBacked.status, 'approved');
  const grantNow = Date.now();
  await queryStore.startExecution(target, owner, connection, grantBacked.id, grantNow);
  const grantPage = await queryStore.pageExecution(target, owner, connection, grantBacked.id, grantNow, undefined, 10);
  assert.equal(grantPage.request?.status, 'executed');
  assert.deepEqual(grantPage.items.map(({ preview }) => preview), ['Older note']);
  // Keep the request itself valid to isolate the grant's exact expiry check.
  await db.prepare('UPDATE synced_query_requests SET expires_at_ms = ? WHERE id = ?').bind(expires + 1, grantBacked.id).run();
  assert.equal((await queryStore.pageExecution(target, owner, connection, grantBacked.id, expires, undefined, 10)).request, undefined);

  const [grant] = await queryStore.listGrants(target, owner);
  assert.equal(grant.expires_at_ms, expires);
  assert.equal(await queryStore.revokeGrant(target, owner, grant.id), true);
  assert.equal((await queryStore.readExecution(target, owner, connection, grantBacked.id, grantNow, [grantPage.items[0].ref])).size, 0);
  assert.equal((await read([tail.ref])).get(tail.ref)?.text, 'Older note');
});

test('release lifecycle cancels a private stage atomically and keeps an authenticated receipt', async (t) => {
  const db = syncDb(t);
  const auth = await stageInstallation(db);
  await stagedBatch(db, auth.session, 1, batchBody(1, 1, 'private-note', null)).run();

  await assertReply(await callLifecycle(db, { ...auth, credentialHash: 'wrong' }, 'cancel', '{}'), 401, { error: 'unauthorized' });
  await assertReply(await callLifecycle(db, auth, 'finish'), 200, { state: 'open' });
  await assertReply(await callLifecycle(db, auth, 'cancel', '{}'), 200, { state: 'cancelled' });
  await assertReply(await callLifecycle(db, auth, 'cancel', '{}'), 200, { state: 'cancelled' });
  await assertReply(await callLifecycle(db, auth, 'finish'), 200, { state: 'cancelled' });
  await assertReply(await callLifecycle(db, { ...auth, owner: 'wrong' }, 'finish'), 401, { error: 'unauthorized' });
  assert.equal(await db.prepare('SELECT count(*) AS count FROM staged_text_batches').first('count'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS count FROM release_stage_installations').first('count'), 0);
  assert.equal(await db.prepare('SELECT active FROM synced_fixture_journals WHERE journal = ?').bind(journal).first('active'), 0);
});

test('migration accepted writes preserve old-phone conflicts and receipts across the return-to-local fence', async (t) => {
  const db = syncDb(t);
  const notes = openDb(t);
  notes.migrate(notesMigrations);
  const auth = await stageInstallation(db);
  const initial = notePayload('phone-note', 'Original phone text');
  const payload = (text) => JSON.stringify({ ...initial, text });
  await stagedBatch(db, auth.session, 1, batchBody(1, 1, initial.id, JSON.stringify(initial))).run();
  assert.equal(await closeLegacyCopies(notes), true);
  const activation = await activate(db, auth, 1);

  const send = (body) => callLifecycle(db, auth, 'live-batches', body);
  const oldPhone = batchBody(2, 2, initial.id, payload('Phone edit without a base'));
  await assertReply(await send(oldPhone), 200, { acknowledged: 2 });

  const store = { db, journal };
  const edit = await queryStore.editSyncedNote(store, connection, {
    noteId: initial.id, operationId: randomUUID(), text: 'Concurrent agent edit', baseRevision: 2, sourceEditedAtMs: 1650,
  });
  assert.equal(edit.status, 'edited');
  const stale = batchBody(3, 3, initial.id, payload('Stale phone edit'));
  await assertReply(await send(stale), 200, { acknowledged: 3, conflictRevision: 3 });
  await assertReply(await send(stale), 200, { acknowledged: 3, conflictRevision: 3 });
  await assertReply(await send(stale + ' '), 409, { error: 'different_retry' });

  const deleteBody = batchBody(4, 4, initial.id, null, { baseRevision: 3 });
  await assertReply(await send(deleteBody), 200, { acknowledged: 4 });
  const retired = batchBody(5, 5, initial.id, payload('Attempted revival'), { baseRevision: 4 });
  await assertReply(await send(retired), 200, { acknowledged: 5, deletedRevision: 4 });
  const { results } = await db.prepare(`SELECT base_revision, client, accepted, result_revision, deleted_revision
    FROM operations WHERE journal = ? AND client = 'migration' ORDER BY sequence`).bind(journal).all();
  assert.deepEqual(results, [
    { base_revision: null, client: 'migration', accepted: 1, result_revision: 1, deleted_revision: null },
    { base_revision: 1, client: 'migration', accepted: 1, result_revision: 2, deleted_revision: null },
    { base_revision: 2, client: 'migration', accepted: 0, result_revision: 3, deleted_revision: null },
    { base_revision: 3, client: 'migration', accepted: 1, result_revision: 4, deleted_revision: null },
    { base_revision: 4, client: 'migration', accepted: 0, result_revision: 4, deleted_revision: 4 },
  ]);
  const saved = await readAcceptedSnapshot(db, journal);
  assert.deepEqual(saved.retired, [{ noteId: initial.id, revision: 4, deleted: true }]);
  await assertReply(await readReleaseJournal(db, notes, auth, 'snapshot'), 200, saved);
  assert.equal((await readReleaseJournal(db, notes, auth, `changes?after=${activation.cursor}`)).status, 200);

  const rollback = { state: 'rolled_back', through: 5, cursor: saved.cursor };
  await assertReply(await callLifecycle(db, auth, 'rollback', '{}'), 200, rollback);
  await assertReply(await callLifecycle(db, auth, 'rollback', '{}'), 200, rollback);
  await assertReply(await callLifecycle(db, auth, 'finish'), 200, rollback);
  await assertReply(await readReleaseJournal(db, notes, auth, 'snapshot'), 404, { error: 'not_found' });
  await assertReply(await readReleaseJournal(db, notes, auth, `changes?after=${activation.cursor}`), 404, { error: 'not_found' });
  const tooLate = batchBody(6, 6, initial.id, payload('Sent after rollback'));
  await assertReply(await send(tooLate), 409, { error: 'stage_closed' });
  assert.equal((await queryStore.createSyncedNote(store, connection, {
    operationId: randomUUID(), text: 'Created after rollback', sourceCreatedAtMs: null, captureZone: 'UTC',
  })).status, 'inactive');

  const reconcile = async (number, body) => callLifecycle(db, auth, 'reconcile', JSON.stringify({ number, digest: await digest(body) }));
  await assertReply(await reconcile(3, stale), 200, { acknowledged: 3, conflictRevision: 3 });
  await assertReply(await reconcile(4, deleteBody), 200, { acknowledged: 4 });
  await assertReply(await reconcile(5, retired + ' '), 409, { error: 'different_retry' });
  await assertReply(await reconcile(6, tooLate), 200, { committed: false });
  assert.deepEqual(await readAcceptedSnapshot(db, journal), saved);
  assert.equal(await legacyState(notes).first('suspended'), 1);
});
