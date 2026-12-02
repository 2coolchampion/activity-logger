import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startFixtureWorker } from './fixture-worker.mjs';

const input = (noteId, baseRevision, text) => ({ journalId: 'synthetic-walk', operationId: randomUUID(), noteId, baseRevision, text });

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
