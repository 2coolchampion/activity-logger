import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startFixtureWorker } from './fixture-worker.mjs';

const input = (noteId, baseRevision, text) => ({ journalId: 'synthetic-walk', operationId: randomUUID(), noteId, baseRevision, text });

test('the Worker requires an update on authenticated reads and writes for an unsupported fixture version', async (t) => {
  const { request, restartWorker } = await startFixtureWorker(t, { supportedVersions: '2' });
  const create = input(randomUUID(), null, 'Walked 5 minutes.');
  const edit = input(create.noteId, 1, 'Walked 10 minutes.');
  const write = (client, body, version) => request(client, '/operations', { method: 'POST', body, version });
  const update = { status: 426, body: { error: 'update_required' } };

  const seeded = await write('b', create, '2');
  assert.equal(seeded.body.kind, 'accepted');
  const current = seeded.body.note;
  for (const path of ['/changes', '/snapshot', `/notes/${create.noteId}`]) {
    assert.deepEqual(await request('a', path, { version: '1' }), update);
    assert.deepEqual(await request('a', path), update);
    assert.equal((await request('b', path, { version: '2' })).status, 200);
  }
  assert.deepEqual(await write('a', edit, '1'), update);
  assert.deepEqual((await request('b', '/changes', { version: '2' })).body.changes, [current]);
  for (const version of ['1', '2']) {
    assert.equal((await request(null, '/changes', { version })).status, 401);
    assert.equal((await write(null, edit, version)).status, 401);
  }

  const accepted = await write('a', edit, '2');
  assert.deepEqual(accepted.body, { kind: 'accepted', note: { noteId: create.noteId, revision: 2, text: edit.text } });
  assert.deepEqual(await write('a', edit, '2'), accepted);
  const expectedFeed = [current, accepted.body.note];
  assert.deepEqual((await request('b', '/changes', { version: '2' })).body.changes, expectedFeed);
  await restartWorker('2', { revokeAndroid: true });
  for (const version of ['1', '2']) {
    assert.equal((await request('a', '/changes', { version })).status, 401);
    assert.equal((await write('a', edit, version)).status, 401);
  }
  assert.deepEqual((await request('b', '/changes', { version: '2' })).body.changes, expectedFeed);
});

test('lost reply, overlapping writes and later replay preserve exactly one accepted feed entry per write', async (t) => {
  const { request, dropReply } = await startFixtureWorker(t);
  const noteId = randomUUID();
  const create = input(noteId, null, 'Walked 5 minutes.');
  const edit = input(noteId, 1, 'Walked 10 minutes.');
  const write = (client, body) => request(client, '/operations', { method: 'POST', body });
  const read = () => request('b', `/notes/${noteId}`);
  assert.equal((await request(null, `/notes/${noteId}`)).status, 401);
  assert.equal((await write('a', create)).body.kind, 'accepted');
  assert.deepEqual((await read()).body, { noteId, revision: 1, text: create.text });

  await dropReply('a', edit);
  assert.deepEqual((await read()).body, { noteId, revision: 2, text: edit.text });
  const feed = (await request('b', '/changes?limit=1')).body;
  assert.deepEqual(feed.changes, [{ noteId, revision: 1, text: create.text }]);
  assert.equal(feed.more, true);
  const nextPath = `/changes?limit=1&after=${encodeURIComponent(feed.cursor)}`;
  const next = (await request('b', nextPath)).body;
  assert.deepEqual(next.changes, [{ noteId, revision: 2, text: edit.text }]);
  assert.equal(next.more, false);
  assert.deepEqual((await request('b', nextPath)).body, next);

  const replay = (await write('a', edit)).body;
  assert.deepEqual(replay, { kind: 'accepted', note: { noteId, revision: 2, text: edit.text } });
  const winner = input(noteId, 2, 'Walked 15 minutes.');
  const stale = input(noteId, 2, 'Walked 20 minutes.');
  assert.equal((await write('b', winner)).body.note.revision, 3);
  const conflict = (await write('a', stale)).body;
  assert.deepEqual(conflict, {
    kind: 'conflict', note: { noteId, revision: 3, text: winner.text }, incomingText: stale.text,
  });
  assert.deepEqual((await write('a', stale)).body, conflict);
  assert.deepEqual((await read()).body, { noteId, revision: 3, text: winner.text });
  assert.deepEqual((await write('a', edit)).body, replay);
  assert.equal((await write('a', { ...edit, text: stale.text })).status, 409);
  assert.equal((await write('b', edit)).status, 409);
  assert.equal((await write('a', { ...edit, journalId: 'ordinary-journal' })).status, 400);
  assert.equal((await write('a', { ...edit, text: 'Private journal contents' })).status, 400);
  assert.equal((await request('b', '/changes?after=invalid')).status, 400);
  const all = (await request('b', '/changes')).body;
  assert.deepEqual(all.changes.map(({ revision, text }) => [revision, text]), [
    [1, create.text], [2, edit.text], [3, winner.text],
  ]);
  assert.deepEqual((await request('b', `/changes?after=${encodeURIComponent(all.cursor)}`)).body.changes, []);
});

test('deletion retires the note and preserves one durable stale-edit outcome', async (t) => {
  const { request, dropReply } = await startFixtureWorker(t);
  const noteId = randomUUID();
  const write = (client, body) => request(client, '/operations', { method: 'POST', body });
  const original = input(noteId, null, 'Walked 5 minutes.');
  const stale = input(noteId, 1, 'Walked 20 minutes.');
  assert.equal((await write('a', original)).body.kind, 'accepted');
  assert.deepEqual((await request('b', `/notes/${noteId.toUpperCase()}`)).body, { noteId, revision: 1, text: original.text });
  const deletion = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId, baseRevision: 1, kind: 'delete' };
  const tombstone = { noteId, revision: 2, deleted: true };
  assert.deepEqual((await write('b', deletion)).body, { kind: 'accepted', tombstone });
  assert.equal((await request('a', `/notes/${noteId}`)).status, 404);
  const deleted = { kind: 'deleted', tombstone, incomingText: stale.text };
  await dropReply('a', stale);
  const retries = await Promise.all([write('a', stale), write('a', stale)]);
  assert.deepEqual(retries.map(({ body }) => body), [deleted, deleted]);
  assert.equal((await write('a', { ...stale, text: original.text })).status, 409);
  assert.equal((await request('b', `/notes/${noteId}`)).status, 404);
  assert.deepEqual((await request('b', '/changes')).body.changes, [
    { noteId, revision: 1, text: original.text }, tombstone,
  ]);
});

test('compaction expires old cursors and retires a backup identity across snapshot catch-up', async (t) => {
  const { request } = await startFixtureWorker(t);
  const write = (client, body) => request(client, '/operations', { method: 'POST', body });
  const read = (id) => request('b', `/notes/${id}`);
  const backup = JSON.parse(await readFile(new URL('../../app/src/test/resources/old-walk-backup.json', import.meta.url), 'utf8'));
  const [backupNote] = backup.entries;
  const original = input(backupNote.id, null, 'Walked 5 minutes.');
  await write('a', original);
  const first = (await request('b', '/changes')).body;
  const deletion = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: backupNote.id, baseRevision: 1, kind: 'delete' };
  const tombstone = (await write('b', deletion)).body.tombstone;
  const seeded = input(randomUUID(), null, 'Walked 10 minutes.');
  const seededNote = (await write('b', seeded)).body.note;
  const compact = (client) => request(client, '/compact', { method: 'POST' });
  assert.equal((await compact('a')).status, 403);
  assert.equal((await compact('b')).status, 200);
  assert.deepEqual(await request('b', `/changes?after=${first.cursor}`), {
    status: 410, body: { error: 'resync_required' },
  });
  assert.equal((await request('b', '/changes')).status, 410);
  const snapshot = (await request('b', '/snapshot')).body;
  assert.deepEqual(snapshot.notes, [seededNote]);
  assert.deepEqual(snapshot.retired, [tombstone]);
  assert.match(snapshot.cursor, /^[a-f0-9-]+$/);

  const edit = input(seeded.noteId, 1, 'Walked 15 minutes.');
  const newNote = (await write('b', edit)).body.note;
  const page = (await request('b', `/changes?after=${snapshot.cursor}`)).body;
  assert.deepEqual(page.changes, [newNote]);
  assert.equal(page.more, false);
  assert.deepEqual((await write('a', original)).body, { kind: 'accepted', note: first.changes[0] });
  assert.deepEqual((await write('b', deletion)).body, { kind: 'accepted', tombstone });
  for (const noteId of [backupNote.id, backupNote.id.toUpperCase()]) {
    for (const baseRevision of [1, null]) {
      const fromBackup = input(noteId, baseRevision, 'Walked 20 minutes.');
      const retired = { kind: 'deleted', tombstone, incomingText: fromBackup.text };
      assert.deepEqual((await write('a', fromBackup)).body, retired);
      assert.deepEqual((await write('a', fromBackup)).body, retired);
      const otherCase = noteId === backupNote.id ? noteId.toUpperCase() : backupNote.id;
      assert.equal((await write('a', { ...fromBackup, noteId: otherCase })).status, 409);
    }
    assert.equal((await read(noteId)).status, 404);
  }
  assert.deepEqual((await request('b', `/changes?after=${page.cursor}`)).body.changes, []);
});
