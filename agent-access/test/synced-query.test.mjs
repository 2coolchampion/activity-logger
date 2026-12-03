import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { authorize, onlyText, registerClient, startQueryWorker, submitApproval } from './query-worker.mjs';

const range = { from: '2026-11-30', to: '2026-12-02', time_zone: 'Europe/Zagreb', time_field: 'created_at' };

test('only the owner can review and decide a connection’s exact pending query', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t);
  const registration = await registerClient(worker.origin);
  const requester = await authorize(t, worker, registration, 'notes:synced-query');
  const other = await authorize(t, worker, registration, 'notes:synced-query');
  assert.deepEqual((await requester.client.listTools()).tools.map(({ name }) => name).sort(),
    ['get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
  const pending = onlyText(await requester.call('request_synced_notes', range));
  const { approval_url, execution_id } = pending;
  assert.deepEqual(pending, { status: 'pending', approval_url, execution_id });
  assert.ok(approval_url.startsWith(`${worker.origin}/owner/synced-query/`));
  assert.deepEqual(onlyText(await requester.call('list_synced_notes', { execution_id })), { status: 'pending' });
  assert.equal((await other.call('list_synced_notes', { execution_id })).isError, true);
  assert.equal((await requester.call('get_synced_notes', { execution_id, refs: ['a'.repeat(12)] })).isError, true);
  const initialPage = await fetch(approval_url);
  assert.equal(initialPage.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await initialPage.text(), /Europe\/Zagreb|Home server|2026-12-02/);
  const wrongCode = await submitApproval(approval_url, { decision: 'review', code: '0'.repeat(64) });
  assert.equal(wrongCode.status, 403);
  const review = await submitApproval(approval_url, { decision: 'review', code: worker.ownerCode });
  assert.equal(review.status, 200);
  const html = await review.text();
  assert.match(html, /OpenCode · Home server &#60;fixture&#62;/);
  assert.match(html, /2026-11-30[\s\S]*2026-12-02[\s\S]*inclusive/);
  assert.match(html, /Europe\/Zagreb/);
  const proof = html.match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(proof);
  assert.equal((await submitApproval(approval_url, { decision: 'approve', proof: 'forged' })).status, 403);
  assert.equal((await submitApproval(approval_url, { decision: 'deny', proof })).status, 200);
  assert.deepEqual(onlyText(await requester.call('list_synced_notes', { execution_id })), { status: 'denied' });
  assert.equal((await submitApproval(approval_url, { decision: 'approve', proof })).status, 409);
});

test('an approved query freezes accepted text and keeps its continuation and references scoped', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t);
  const registration = await registerClient(worker.origin);
  const agent = await authorize(t, worker, registration, 'notes:synced-query');
  const other = await authorize(t, worker, registration, 'notes:synced-query');
  const legacy = await authorize(t, worker, registration, 'notes:read');
  const bikeId = '10000000-0000-4000-8000-000000000022';
  const after = '10000000-0000-4000-8000-000000000023';
  const primary = await request(agent, range);
  const another = await request(agent, { ...range, time_field: 'edited_at' });

  const proof = await review(worker, primary.approval_url);
  assert.equal((await submitApproval(another.approval_url, { decision: 'approve', proof })).status, 403);
  assert.equal((await submitApproval(primary.approval_url,
    { decision: 'approve', proof, time_field: 'edited_at' })).status, 400);
  assert.equal((await submitApproval(primary.approval_url,
    { decision: 'approve', proof, to: '2027-01-01' })).status, 400);
  assert.deepEqual(await list(agent, primary), { status: 'pending' });
  assert.equal((await submitApproval(primary.approval_url, { decision: 'approve', proof })).status, 200);
  assert.equal((await submitApproval(primary.approval_url, { decision: 'approve', proof })).status, 409);

  // The first successful result is discarded while the same execution starts concurrently.
  const [, page1] = await Promise.all([list(agent, primary, { limit: 1 }), list(agent, primary, { limit: 1 })]);
  assert.deepEqual(page1.notes, [{
    ref: page1.notes[0].ref, date: '2026-12-01', preview: 'Picked up the bike.',
  }]);
  assert.equal(page1.status, 'approved');
  assert.match(page1.next_cursor, /^[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(page1), /10000000-|Private staged|Legacy selected/);
  const continuation = { limit: 1, cursor: page1.next_cursor };
  const page2 = await list(agent, primary, continuation);
  assert.deepEqual(page2.notes.map((note) => note.preview), ['Packed lunch.']);
  assert.equal(page2.next_cursor, null);

  await syncWrite(worker, {
    noteId: after, baseRevision: null, text: 'Walked 5 minutes.', occurredAt: '2026-12-02T10:00:00Z',
  });
  assert.deepEqual(await list(agent, primary, { limit: 1 }), page1);
  assert.deepEqual(await list(agent, primary, continuation), page2);
  assert.equal((await agent.call('list_synced_notes', { execution_id: primary.execution_id, to: '2027-01-01' })).isError, true);
  assert.equal((await agent.call('list_synced_notes',
    { execution_id: primary.execution_id, time_field: 'edited_at' })).isError, true);

  const full = await list(agent, primary, { include_metadata: true });
  assert.deepEqual(full.notes[0], {
    ...page1.notes[0], created_at: '2026-12-01T10:00:00.000Z',
    edited_at: '2026-12-01T12:00:00.000Z', capture_zone: 'Europe/Zagreb',
  });
  assert.deepEqual(full.notes[1], {
    ...page2.notes[0], created_at: '2026-12-01T10:00:00.000Z', edited_at: null, capture_zone: 'UTC',
  });
  const bike = page1.notes[0].ref;
  const lunch = page2.notes[0].ref;
  assert.deepEqual(onlyText(await details(agent, primary, [lunch, bike])), {
    notes: [{ ref: lunch, text: 'Packed lunch.' }, { ref: bike, text: 'Picked up the bike.' }],
  });
  assert.deepEqual(onlyText(await details(agent, primary, [bike], { include_metadata: true })), {
    notes: [{
      ref: bike, text: 'Picked up the bike.', created_at: '2026-12-01T10:00:00.000Z',
      edited_at: '2026-12-01T12:00:00.000Z', capture_zone: 'Europe/Zagreb',
    }],
  });
  assert.equal((await other.call('list_synced_notes', {
    execution_id: primary.execution_id, cursor: continuation.cursor,
  })).isError, true);
  assert.equal((await details(other, primary, [bike])).isError, true);
  assert.equal((await details(agent, primary, [bike, 'a'.repeat(12)])).isError, true);

  const overlap = await approve(worker, agent, { ...range, from: '2026-12-01' });
  const overlapping = await list(agent, overlap);
  assert.deepEqual(overlapping.notes.map(({ preview }) => preview), ['Walked 5 minutes.', 'Picked up the bike.', 'Packed lunch.']);
  assert.equal((await details(agent, overlap, [overlapping.notes[0].ref, bike])).isError, true);
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: overlap.execution_id, cursor: continuation.cursor,
  })).isError, true);
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: primary.execution_id, cursor: continuation.cursor.slice(0, -1) + (continuation.cursor.endsWith('0') ? '1' : '0'),
  })).isError, true);

  const copies = await legacy.call('list_shared_notes', { from: '2026-12-01T00:00:00Z', to: '2026-12-04T00:00:00Z' });
  assert.deepEqual(copies.structuredContent.notes.map(({ id, preview }) => ({ id, preview })),
    [{ id: bikeId, preview: 'Legacy selected copy.' }]);
  assert.equal((await legacy.call('get_shared_note', { note_id: bike })).isError, true);
  await assert.rejects(legacy.call('list_synced_notes', { execution_id: primary.execution_id }), /Tool list_synced_notes not found/);
  await assert.rejects(agent.call('get_shared_note', { note_id: bikeId }), /Tool get_shared_note not found/);

  await syncWrite(worker, {
    noteId: bikeId, baseRevision: 1, text: 'Walked 15 minutes.', occurredAt: '2026-12-02T11:00:00Z',
  });
  assert.deepEqual(onlyText(await details(agent, primary, [bike])).notes, [{ ref: bike, text: 'Picked up the bike.' }]);
  assert.deepEqual((await list(agent, primary, { limit: 1 })).notes, page1.notes);
  const edited = await approve(worker, agent, { ...range, time_field: 'edited_at' });
  assert.deepEqual((await list(agent, edited)).notes.map(({ preview }) => preview), ['Walked 15 minutes.']);

  worker.wrangle('d1', 'execute', 'SYNC', '--file', 'fixtures/synced-query-delete-lunch.sql');
  assert.deepEqual((await list(agent, primary, continuation)).notes, []);
  assert.equal((await details(agent, primary, [bike, lunch])).isError, true);
  assert.deepEqual((await list(agent, overlap)).notes.map(({ preview }) => preview), ['Walked 5 minutes.', 'Picked up the bike.']);

  // Closing current visibility immediately covers an execution with an existing cursor and refs.
  worker.wrangle('d1', 'execute', 'SYNC', '--command',
    "UPDATE synced_fixture_journals SET active = 0 WHERE journal = 'synthetic-walk'");
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: primary.execution_id, cursor: continuation.cursor,
  })).isError, true);
  assert.equal((await details(agent, primary, [bike])).isError, true);
});

test('recorded dates and local-day boundaries are enforced and requests expire', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t);
  const registration = await registerClient(worker.origin);
  const agent = await authorize(t, worker, registration, 'notes:synced-query');
  const cases = [
    [{ from: '2026-03-29', to: '2026-03-29', time_zone: 'Europe/Zagreb' }, ['Spring just below upper.', 'Spring lower.']],
    [{ from: '2026-10-25', to: '2026-10-25', time_zone: 'Europe/Zagreb' }, ['Autumn just below upper.', 'Autumn lower.']],
    [{ from: '2026-04-04', to: '2026-04-04', time_zone: 'UTC' }, ['UTC just below upper.', 'UTC lower.']],
    [{ from: '2026-03-29T00:00:00+01:00', to: '2026-03-30T00:00:00+02:00', time_zone: 'Europe/Zagreb',
      time_field: 'edited_at' }, ['Spring upper.']],
    [{ from: '2026-04-04T00:00:00Z', to: '2026-04-05T00:00:00Z', time_zone: 'UTC', time_field: 'edited_at' }, ['UTC upper.']],
  ];
  for (const [bounds, expected] of cases) {
    const run = await approve(worker, agent, bounds);
    assert.deepEqual((await list(agent, run)).notes.map(({ preview }) => preview), expected);
  }
  for (const bounds of [
    { ...range, time_zone: 'Not/A_Timezone' },
    { ...range, time_zone: '+03:00' },
    { ...range, from: '2026-12-01T02:00:00Z' },
    { ...range, from: '2026-12-30' },
  ]) assert.equal((await agent.call('request_synced_notes', bounds)).isError, true);

  const expiredPending = await request(agent, range);
  const pendingProof = await review(worker, expiredPending.approval_url);
  const expiredRun = await approve(worker, agent, range);
  const page = await list(agent, expiredRun, { limit: 1 });
  for (const { execution_id } of [expiredPending, expiredRun]) {
    worker.wrangle('d1', 'execute', 'SYNC', '--command',
      `UPDATE synced_query_requests SET expires_at_ms = 0 WHERE id = '${execution_id}'`);
    assert.equal((await agent.call('list_synced_notes', { execution_id })).isError, true);
  }
  assert.equal((await submitApproval(expiredPending.approval_url, { decision: 'approve', proof: pendingProof })).status, 409);
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: expiredRun.execution_id, cursor: page.next_cursor,
  })).isError, true);
  assert.equal((await details(agent, expiredRun, [page.notes[0].ref])).isError, true);
});

async function request(agent, range) {
  return onlyText(await agent.call('request_synced_notes', range));
}

async function list(agent, pending, page = {}) {
  return onlyText(await agent.call('list_synced_notes', { execution_id: pending.execution_id, ...page }));
}

function details(agent, pending, refs, args = {}) {
  return agent.call('get_synced_notes', { execution_id: pending.execution_id, refs, ...args });
}

async function review(worker, url) {
  const response = await submitApproval(url, { decision: 'review', code: worker.ownerCode });
  assert.equal(response.status, 200);
  const proof = (await response.text()).match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(proof);
  return proof;
}

async function approve(worker, agent, range) {
  const pending = await request(agent, range);
  const proof = await review(worker, pending.approval_url);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'approve', proof })).status, 200);
  return pending;
}

async function syncWrite(worker, operation) {
  const response = await fetch(`${worker.origin}/v1/fixture/operations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${worker.fixtureKey}` },
    body: JSON.stringify({ journalId: 'synthetic-walk', operationId: randomUUID(), ...operation }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    kind: 'accepted', note: { noteId: operation.noteId, revision: (operation.baseRevision ?? 0) + 1, text: operation.text },
  });
}
