import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';
import { startStagingWorker } from './staging-worker.mjs';

const digest = (text) => createHash('sha256').update(text).digest('hex');

test('private staged batches replay exactly and stay out of accepted, approved, and selected-copy reads', { timeout: 90000 }, async (t) => {
  const worker = await startStagingWorker(t);
  const registration = await registerClient(worker.origin);
  const synced = await authorize(t, worker, registration, 'notes:synced-query');
  const legacy = await authorize(t, worker, registration, 'notes:read');
  const bikeId = '10000000-0000-4000-8000-000000000022';
  const session = randomUUID();
  const stageAddress = `${worker.origin}/v1/staging-fixture/${session}`;
  const stageHeaders = { Authorization: `Bearer ${worker.stageKey}`, 'Content-Type': 'application/json' };
  const fixtureHeaders = { Authorization: `Bearer ${worker.fixtureKey}` };
  const feed = () => fetch(`${worker.origin}/v1/fixture/changes`, { headers: fixtureHeaders }).then((r) => r.json());
  const active = await feed();
  const stalePayload = JSON.stringify({ id: bikeId, text: 'Private staged text 🤫', history: [] });
  const first = { number: 1, sequence: 1, noteId: bikeId, offset: 0, part: stalePayload.slice(0, 25), final: false };
  const second = { number: 2, sequence: 1, noteId: bikeId, offset: first.part.length, part: stalePayload.slice(25), final: true };
  const write = (value) => fetch(`${stageAddress}/batches`, { method: 'POST', headers: stageHeaders, body: JSON.stringify(value) });
  const checkpoint = (n, headers = stageHeaders) => fetch(`${stageAddress}/checkpoint?through=${n}`, { headers });

  assert.equal((await checkpoint(0, {})).status, 401);
  assert.equal((await checkpoint(0, fixtureHeaders)).status, 401);
  assert.equal((await checkpoint(0, { Authorization: `Bearer ${synced.tokens.access_token}` })).status, 401);
  assert.equal((await write(second)).status, 409);
  assert.deepEqual(await (await write(first)).json(), { acknowledged: 1 });
  assert.equal((await checkpoint(1)).status, 409, 'an unfinished note cannot be verified');
  assert.deepEqual(await (await write(first)).json(), { acknowledged: 1 });
  assert.equal((await write({ ...first, part: 'different' })).status, 409);
  assert.deepEqual(await (await write(second)).json(), { acknowledged: 2 });
  assert.deepEqual(await (await checkpoint(2)).json(), {
    through: 2, sequence: 1, manifest: digest(`staged-text-v1\nnote ${bikeId} ${digest(stalePayload)}\n`),
  });
  assert.deepEqual(await feed(), active);
  const current = await fetch(`${worker.origin}/v1/fixture/notes/${bikeId}`, { headers: fixtureHeaders });
  assert.equal((await current.json()).text, 'Picked up the bike.');
  assert.equal((await fetch(`${worker.origin}/v1/fixture/notes/${bikeId}`)).status, 401);

  const scope = { from: '2026-11-30', to: '2026-12-02', time_zone: 'Europe/Zagreb', time_field: 'created_at' };
  const { approval_url, execution_id } = onlyText(await synced.call('request_synced_notes', scope));
  const reviewed = await submitApproval(approval_url, { decision: 'review', code: worker.ownerCode });
  const proof = (await reviewed.text()).match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(proof);
  assert.equal((await submitApproval(approval_url, { decision: 'approve', proof })).status, 200);
  const listing = onlyText(await synced.call('list_synced_notes', { execution_id }));
  assert.deepEqual(listing.notes.map((note) => note.preview), ['Picked up the bike.', 'Packed lunch.']);
  const detail = onlyText(await synced.call('get_synced_notes', { execution_id, refs: [listing.notes[0].ref] }));
  assert.equal(detail.notes[0].text, 'Picked up the bike.');
  const selected = await legacy.call('list_shared_notes', { from: '2026-12-01T00:00:00Z', to: '2026-12-03T00:00:00Z' });
  assert.deepEqual(selected.structuredContent.notes.map((note) => note.preview), ['Legacy selected copy.']);

  const deletion = { number: 3, sequence: 2, noteId: bikeId, offset: 0, part: null, final: true };
  assert.deepEqual(await (await write(deletion)).json(), { acknowledged: 3 });
  assert.deepEqual(await (await checkpoint(3)).json(), {
    through: 3, sequence: 2, manifest: digest(`staged-text-v1\ndeleted ${bikeId}\n`),
  });
  assert.deepEqual(await feed(), active, 'a private tombstone leaves the accepted journal intact');
  worker.wrangle('d1', 'execute', 'STAGE', '--command', 'DELETE FROM staged_text_batches WHERE batch_number = 2');
  assert.equal((await checkpoint(3)).status, 409, 'a checkpoint with a missing batch is rejected');

  const secondStage = `${worker.origin}/v1/staging-fixture/${randomUUID()}`;
  const secondWrite = await fetch(`${secondStage}/batches`, {
    method: 'POST', headers: stageHeaders, body: JSON.stringify({ ...first, part: stalePayload, final: true }),
  });
  assert.equal(secondWrite.status, 200);
  const cancel = (headers = stageHeaders) => fetch(`${stageAddress}/cancel`, { method: 'POST', headers });
  assert.equal((await cancel(fixtureHeaders)).status, 401);
  await (await cancel()).body.cancel();
  assert.deepEqual(await (await fetch(`${stageAddress}/finish`, { headers: stageHeaders })).json(), { state: 'cancelled' });
  assert.deepEqual(await (await cancel()).json(), { state: 'cancelled' });
  assert.equal((await write(first)).status, 409);
  assert.equal((await checkpoint(0)).status, 409);
  assert.equal((await fetch(`${secondStage}/checkpoint?through=1`, { headers: stageHeaders })).status, 200);
  assert.deepEqual(await feed(), active);
  const remaining = JSON.parse(worker.wrangle('d1', 'execute', 'STAGE', '--json', '--command',
    'SELECT session_id FROM staged_text_batches ORDER BY batch_number')).flatMap((step) => step.results);
  assert.deepEqual(remaining, [{ session_id: secondStage.split('/').at(-1) }]);
});
