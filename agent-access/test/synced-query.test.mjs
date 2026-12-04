import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { authorize, authorizeTools, onlyText, registerClient, startQueryWorker, submitApproval } from './query-worker.mjs';

const range = { from: '2026-11-30', to: '2026-12-02', time_zone: 'Europe/Zagreb', time_field: 'created_at' };
const grantPath = '/owner/synced-read-grants';
const day = 24 * 60 * 60 * 1000;

test('a named grant opens fresh queries for one connection and revocation retires their pages and details', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t, { clock: true });
  const now = await (await fetch(worker.origin + '/test/clock')).json();
  await setClock(worker, now);
  const registration = await registerClient(worker.origin);
  const agent = await authorize(t, worker, registration, 'notes:synced-query');
  const other = await authorize(t, worker, registration, 'notes:synced-query');
  const legacy = await authorize(t, worker, registration, 'notes:read');
  const independent = await approve(worker, agent, range);

  const grantQuery = await request(agent, range);
  const earlierPending = await request(agent, range);
  const proof = await review(worker, grantQuery.approval_url);
  const earlierProof = await review(worker, earlierPending.approval_url);
  const widened = await submitApproval(grantQuery.approval_url, { decision: 'grant', proof });
  assert.equal(widened.status, 200);
  assert.match(await widened.text(), /30 days|30-day/);
  assert.equal((await submitApproval(grantQuery.approval_url, { decision: 'grant', proof })).status, 409);
  assert.equal((await submitApproval(earlierPending.approval_url, { decision: 'grant', proof: earlierProof })).status, 409);

  const grantedPage = await list(agent, grantQuery, { limit: 1 });
  assert.deepEqual(grantedPage.notes.map(({ preview }) => preview), ['Picked up the bike.']);
  const fresh = await request(agent, { ...range, from: '2026-04-04', to: '2026-04-04', time_zone: 'UTC' });
  assert.deepEqual(fresh, { status: 'approved', execution_id: fresh.execution_id });
  assert.deepEqual((await list(agent, fresh)).notes.map(({ preview }) => preview),
    ['UTC just below upper.', 'UTC just above lower.', 'UTC lower.']);
  assert.equal((await request(other, range)).status, 'pending');
  assert.equal((await details(other, grantQuery, [grantedPage.notes[0].ref])).isError, true);
  await assert.rejects(legacy.call('request_synced_notes', range), /Tool request_synced_notes not found/);

  const gate = worker.origin + grantPath;
  assert.doesNotMatch(await (await fetch(gate)).text(), /Home server/);
  assert.equal((await submitApproval(gate, { action: 'view', code: '0'.repeat(64) })).status, 403);
  const listed = await submitApproval(gate, { action: 'view', code: worker.ownerCode });
  assert.equal(listed.status, 200);
  const html = await listed.text();
  assert.match(html, /OpenCode · Home server &#60;fixture&#62;/);
  assert.ok(html.includes(new Date(now + 30 * day).toISOString()));
  const grant = html.match(/name="grant" value="([^"]+)"/)?.[1];
  const deadline = html.match(/name="deadline" value="([^"]+)"/)?.[1];
  const managementProof = html.match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(grant && deadline && managementProof);
  const mutation = { grant, deadline, proof: managementProof };
  const renamed = await submitApproval(gate, { ...mutation, action: 'rename', label: 'Home & archive' });
  assert.equal(renamed.status, 200);
  assert.match(await renamed.text(), /Home &#38; archive/);

  const [revoked, rotation] = await Promise.all([
    submitApproval(gate, { ...mutation, action: 'revoke' }),
    refresh(worker, agent.registration, agent.tokens.refresh_token),
  ]);
  assert.equal(revoked.status, 200);
  assert.doesNotMatch(await revoked.text(), /Home &#38; archive/);
  assert.equal(rotation.status, 200);
  const rotated = await authorizeTools(t, worker, (await rotation.json()).access_token);
  assert.equal((await request(rotated, range)).status, 'pending');
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: grantQuery.execution_id, cursor: grantedPage.next_cursor,
  })).isError, true);
  assert.equal((await details(rotated, grantQuery, [grantedPage.notes[0].ref])).isError, true);
  assert.equal((await list(agent, independent)).status, 'approved');

  const next = await request(rotated, range);
  assert.equal((await submitApproval(next.approval_url,
    { decision: 'grant', proof: await review(worker, next.approval_url) })).status, 200);
  assert.equal((await details(rotated, grantQuery, [grantedPage.notes[0].ref])).isError, true);

  const legacyBounds = { from: '2026-12-01T00:00:00Z', to: '2026-12-03T00:00:00Z' };
  const publishUrl = worker.origin + '/sharing/notes';
  const ownerHeaders = { Authorization: `Bearer ${worker.ownerCode}` };
  const ownerCopy = {
    id: 'phone-cutover-fixture', created_at_ms: Date.parse(legacyBounds.from), capture_zone: 'UTC',
    edited_at_ms: null, legacy_saved_at_ms: null, body: 'Owner selected this old copy.',
  };
  const publish = (note) => fetch(publishUrl, { method: 'PUT',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ notes: [note] }) });
  assert.equal((await publish(ownerCopy)).status, 204);
  assert.equal((await legacy.call('list_shared_notes', legacyBounds)).structuredContent.notes.length, 2);

  worker.wrangle('d1', 'execute', 'SYNC', '--command',
    "UPDATE synced_fixture_journals SET active = 0 WHERE journal = 'synthetic-walk'");
  assert.equal((await rotated.call('list_synced_notes', { execution_id: next.execution_id })).isError, true);
  assert.equal((await agent.call('list_synced_notes', { execution_id: independent.execution_id })).isError, true);
  assert.equal((await legacy.call('list_shared_notes', legacyBounds)).structuredContent.notes.length, 2);

  // Start receiving a valid publication before suspending legacy access, then
  // finish sending the body after the NOTES cutover transaction has committed.
  let upload;
  const body = new ReadableStream({ start(controller) { upload = controller; } });
  const pendingWrite = fetch(publishUrl, { method: 'PUT', duplex: 'half', body,
    headers: { ...ownerHeaders, 'Content-Type': 'application/json', 'X-Fixture-Observe-Upload': '1' } });
  const encoder = new TextEncoder();
  const replacement = JSON.stringify({ notes: [{ ...ownerCopy, body: 'Replacement selected copy.' }] });
  upload.enqueue(encoder.encode(replacement.slice(0, 20)));
  await waitForUploadRead(worker);
  worker.wrangle('d1', 'execute', 'NOTES', '--file', 'fixtures/synced-query-legacy-cutover.sql');
  upload.enqueue(encoder.encode(replacement.slice(20)));
  upload.close();
  assert.equal((await pendingWrite).status, 403);
  assert.equal((await legacy.call('list_shared_notes', legacyBounds)).isError, true);
  assert.equal((await legacy.call('get_shared_note', { note_id: ownerCopy.id })).isError, true);
  assert.equal((await publish({ ...ownerCopy, body: 'Replacement selected copy.' })).status, 403);
  const availableCopies = await (await fetch(publishUrl, { headers: ownerHeaders })).json();
  assert.deepEqual(availableCopies.notes.map(({ preview }) => preview), [ownerCopy.body]);
  assert.equal((await fetch(`${publishUrl}/${ownerCopy.id}`, { method: 'DELETE', headers: ownerHeaders })).status, 204);
  worker.wrangle('d1', 'execute', 'SYNC', '--file', 'fixtures/synced-query-cutover.sql');
  for (const [connection, run] of [[agent, independent], [rotated, next]]) {
    assert.deepEqual((await list(connection, run)).notes.map(({ preview }) => preview),
      ['Picked up the bike.', 'Packed lunch.']);
  }

  worker.wrangle('d1', 'execute', 'SYNC', '--command',
    "UPDATE synced_fixture_journals SET active = 0 WHERE journal = 'synthetic-walk'");
  assert.equal((await publish(ownerCopy)).status, 403);
  assert.equal((await legacy.call('list_shared_notes', legacyBounds)).isError, true);
  assert.equal((await rotated.call('list_synced_notes', { execution_id: next.execution_id })).isError, true);
});

test('synced credentials refresh after inactivity but pages and references stop at the exact grant deadline', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t, { clock: true });
  const now = await (await fetch(worker.origin + '/test/clock')).json();
  await setClock(worker, now);
  const registration = await registerClient(worker.origin);
  const idle = await authorize(t, worker, registration, 'notes:synced-query');
  const nearDeadline = await authorize(t, worker, registration, 'notes:synced-query');
  const legacy = await authorize(t, worker, registration, 'notes:read');
  // An owner can decide near the end of the pending approval window.
  const lateRequest = await request(nearDeadline, range);
  const approvedAt = now + 9 * 60 * 1000;
  const reviewTime = approvedAt - 60 * 1000;
  await setClock(worker, reviewTime);
  const html = await reviewPage(worker, lateRequest.approval_url);
  assert.ok(html.includes(`expires at <time>${new Date(reviewTime + 30 * day).toISOString()}</time> (UTC)`));
  const proof = approvalProof(html);
  await setClock(worker, approvedAt);
  const lateApproval = await submitApproval(lateRequest.approval_url, { decision: 'grant', proof });
  assert.equal(lateApproval.status, 200);
  assert.ok((await lateApproval.text()).includes(`<time>${new Date(approvedAt + 30 * day).toISOString()}</time>`));
  await widen(worker, await request(idle, range));

  await setClock(worker, now + 6 * day);
  const legacyRotation = await refresh(worker, registration, legacy.tokens.refresh_token);
  assert.equal(legacyRotation.status, 200);
  const legacyToken = (await legacyRotation.json()).refresh_token;
  await setClock(worker, now + 8 * day);
  assert.equal((await refresh(worker, registration, legacyToken)).status, 400);

  await setClock(worker, now + 10 * day);
  const resumed = await authorizeTools(t, worker, await refreshAccess(worker, registration, idle.tokens.refresh_token));
  const resumedQuery = await request(resumed, range);
  assert.equal(resumedQuery.status, 'approved');
  assert.equal((await list(resumed, resumedQuery)).notes[0].preview, 'Picked up the bike.');

  await setClock(worker, approvedAt + 30 * day - 1);
  const lateClient = await authorizeTools(t, worker,
    await refreshAccess(worker, registration, nearDeadline.tokens.refresh_token));
  const last = await request(lateClient, range);
  const page = await list(lateClient, last, { limit: 1 });
  assert.ok(page.next_cursor);
  assert.equal(onlyText(await details(lateClient, last, [page.notes[0].ref])).notes[0].text, 'Picked up the bike.');

  await setClock(worker, approvedAt + 30 * day);
  assert.equal((await request(lateClient, range)).status, 'pending');
  assert.equal((await lateClient.call('list_synced_notes', {
    execution_id: last.execution_id, cursor: page.next_cursor,
  })).isError, true);
  assert.equal((await details(lateClient, last, [page.notes[0].ref])).isError, true);
});

test('pre-upgrade pending requests and credentials without full refresh coverage can still use one-time approval', { timeout: 60000 }, async (t) => {
  const id = randomUUID();
  const worker = await startQueryWorker(t, { previousSeed: (ownerCode) => {
    const owner = 'owner-' + createHash('sha256').update(ownerCode).digest('base64');
    return `INSERT INTO synced_query_requests (id, owner, connection, connection_label, journal, dataset,
      time_field, from_at_ms, to_at_ms, time_zone, from_display, to_display, whole_days, status, expires_at_ms)
      VALUES ('${id}', '${owner}', '${randomUUID()}', 'Existing connection', 'synthetic-walk', 'synced-text',
      'created_at', ${Date.parse('2026-12-01T00:00:00Z')}, ${Date.parse('2026-12-03T00:00:00Z')},
      'UTC', '2026-12-01', '2026-12-02', 1, 'pending', ${Date.now() + 10 * 60 * 1000})`;
  } });
  const priorUrl = worker.origin + '/owner/synced-query/' + id;
  const priorPage = await reviewPage(worker, priorUrl);
  assert.match(priorPage, /Existing connection/);
  assert.doesNotMatch(priorPage, /name="decision" value="grant"/);
  const priorProof = approvalProof(priorPage);
  assert.equal((await submitApproval(priorUrl, { decision: 'grant', proof: priorProof })).status, 409);
  assert.equal((await submitApproval(priorUrl, { decision: 'approve', proof: priorProof })).status, 200);

  const registration = await registerClient(worker.origin);
  const withoutOffline = await authorize(t, worker, registration, 'notes:synced-query', { offline: false });
  const pending = await request(withoutOffline, range);
  const page = await reviewPage(worker, pending.approval_url);
  assert.doesNotMatch(page, /name="decision" value="grant"/);
  const proof = approvalProof(page);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'grant', proof })).status, 409);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'approve', proof })).status, 200);
  assert.equal((await list(withoutOffline, pending)).notes[0].preview, 'Picked up the bike.');

  const withOffline = await authorize(t, worker, registration, 'notes:synced-query');
  const upgraded = await request(withOffline, range);
  await widen(worker, upgraded);
  assert.equal((await list(withOffline, upgraded)).notes[0].preview, 'Picked up the bike.');
});

test('only the owner can review and decide a connection’s exact pending query', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t);
  const challenge = await fetch(`${worker.origin}/mcp`);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /notes:synced-query/);
  const metadata = await (await fetch(`${worker.origin}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(metadata.scopes_supported, ['notes:synced-query']);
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
  const feed = await fixtureGet(worker, '/changes?limit=1');
  assert.equal(feed.changes[0].noteId, bikeId);
  const nextFeed = await fixtureGet(worker, `/changes?limit=1&after=${feed.cursor}`);
  assert.equal(nextFeed.changes[0].text, 'Packed lunch.');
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

  await syncWrite(worker, {
    noteId: '10000000-0000-4000-8000-000000000024', baseRevision: null,
    text: 'Walked 20 minutes.', occurredAt: '2026-11-30T10:00:00Z',
  });
  const visibility = await approve(worker, agent, range);
  const visiblePage = await list(agent, visibility, { limit: 2 });
  assert.deepEqual(visiblePage.notes.map(({ preview }) => preview), ['Walked 5 minutes.', 'Walked 15 minutes.']);
  worker.wrangle('d1', 'execute', 'SYNC', '--file', 'fixtures/synced-query-delete-lunch.sql');
  const visibleAfter = await list(agent, visibility, { limit: 1, cursor: visiblePage.next_cursor });
  assert.deepEqual(visibleAfter.notes.map(({ preview }) => preview), ['Walked 20 minutes.']);
  assert.equal(visibleAfter.next_cursor, null);
  assert.deepEqual((await list(agent, primary, continuation)).notes, []);
  assert.equal((await details(agent, primary, [bike, lunch])).isError, true);
  assert.deepEqual((await list(agent, overlap)).notes.map(({ preview }) => preview), ['Walked 5 minutes.', 'Picked up the bike.']);

  const deletion = await fetch(`${worker.origin}/v1/fixture/operations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${worker.fixtureKey}` },
    body: JSON.stringify({ journalId: 'synthetic-walk', operationId: randomUUID(), noteId: bikeId,
      kind: 'delete', baseRevision: 2 }),
  });
  assert.equal(deletion.status, 200);
  assert.deepEqual(await deletion.json(), { kind: 'accepted', tombstone: { noteId: bikeId, revision: 3, deleted: true } });
  assert.deepEqual((await list(agent, primary)).notes, []);
  assert.deepEqual((await list(agent, primary, continuation)).notes, []);
  assert.equal((await details(agent, primary, [bike])).isError, true);
  const afterDeletion = await approve(worker, agent, range);
  assert.deepEqual((await list(agent, afterDeletion)).notes.map(({ preview }) => preview),
    ['Walked 5 minutes.', 'Walked 20 minutes.']);

  // Closing current visibility immediately covers an execution with an existing cursor and refs.
  worker.wrangle('d1', 'execute', 'SYNC', '--command',
    "UPDATE synced_fixture_journals SET active = 0 WHERE journal = 'synthetic-walk'");
  assert.equal((await agent.call('list_synced_notes', {
    execution_id: primary.execution_id, cursor: continuation.cursor,
  })).isError, true);
  assert.equal((await details(agent, primary, [bike])).isError, true);

  const metadataAfter = await (await fetch(`${worker.origin}/.well-known/oauth-authorization-server`)).json();
  const revoke = await fetch(metadataAfter.revocation_endpoint, {
    method: 'POST', body: new URLSearchParams({ token: agent.tokens.refresh_token, client_id: registration.clientId }),
  });
  assert.equal(revoke.status, 200);
  const revoked = await fetch(`${worker.origin}/mcp`, { headers: { Authorization: `Bearer ${agent.tokens.access_token}` } });
  assert.equal(revoked.status, 401);
  assert.equal((await other.client.listTools()).tools.length, 3);
});

test('recorded dates and local-day boundaries are enforced and requests expire', { timeout: 60000 }, async (t) => {
  const worker = await startQueryWorker(t);
  const registration = await registerClient(worker.origin);
  const agent = await authorize(t, worker, registration, 'notes:synced-query');
  const cases = [
    [{ from: '2026-03-29', to: '2026-03-29', time_zone: 'Europe/Zagreb' }, ['Spring just below upper.', 'Spring just above lower.', 'Spring lower.']],
    [{ from: '2026-10-25', to: '2026-10-25', time_zone: 'Europe/Zagreb' }, ['Autumn just below upper.', 'Autumn just above lower.', 'Autumn lower.']],
    [{ from: '2026-04-04', to: '2026-04-04', time_zone: 'UTC' }, ['UTC just below upper.', 'UTC just above lower.', 'UTC lower.']],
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

test('adding deletion support preserves existing query fixture operations and unknown timestamps', { timeout: 60000 }, async (t) => {
  const operationId = '10000000-0000-4000-8000-000000000070';
  const noteId = '10000000-0000-4000-8000-000000000071';
  const cursor = '10000000-0000-4000-8000-000000000072';
  const worker = await startQueryWorker(t, { previousSeed: `
    INSERT INTO operations (journal, operation_id, client, note_id, base_revision, incoming_text,
      accepted, result_revision, result_text, cursor)
    VALUES ('synthetic-walk', '${operationId}', 'a', '${noteId}', NULL, 'Walked 10 minutes.',
      1, 1, 'Walked 10 minutes.', '${cursor}')
  ` });
  const before = await fixtureGet(worker, '/changes?limit=1');
  assert.equal(before.cursor, cursor);
  assert.deepEqual(before.changes, [{ noteId, revision: 1, text: 'Walked 10 minutes.' }]);
  await syncWrite(worker, { noteId, operationId, baseRevision: null, text: 'Walked 10 minutes.' });
  assert.deepEqual(await fixtureGet(worker, '/changes?limit=1'), before);

  await syncWrite(worker, { noteId, baseRevision: 1, text: 'Walked 20 minutes.', occurredAt: '2026-12-02T09:00:00Z' });
  const agent = await authorize(t, worker, await registerClient(worker.origin), 'notes:synced-query');
  const created = await approve(worker, agent, range);
  assert.deepEqual((await list(agent, created)).notes.map(({ preview }) => preview), ['Picked up the bike.', 'Packed lunch.']);
  const edited = await approve(worker, agent, { ...range, time_field: 'edited_at' });
  const page = await list(agent, edited, { include_metadata: true });
  assert.deepEqual(page.notes[0], {
    ref: page.notes[0].ref, date: '2026-12-02', preview: 'Walked 20 minutes.',
    created_at: null, edited_at: '2026-12-02T09:00:00.000Z', capture_zone: null,
  });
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

async function reviewPage(worker, url) {
  const response = await submitApproval(url, { decision: 'review', code: worker.ownerCode });
  assert.equal(response.status, 200);
  return response.text();
}

function approvalProof(html) {
  const proof = html.match(/name="proof" value="([^"]+)"/)?.[1];
  assert.ok(proof);
  return proof;
}

async function review(worker, url) {
  return approvalProof(await reviewPage(worker, url));
}

async function approve(worker, agent, range) {
  const pending = await request(agent, range);
  const proof = await review(worker, pending.approval_url);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'approve', proof })).status, 200);
  return pending;
}

async function widen(worker, pending) {
  const proof = await review(worker, pending.approval_url);
  assert.equal((await submitApproval(pending.approval_url, { decision: 'grant', proof })).status, 200);
}

async function setClock(worker, time) {
  const response = await fetch(worker.origin + '/test/clock', { method: 'PUT', body: JSON.stringify(time) });
  assert.equal(response.status, 200);
  assert.equal(await response.json(), time);
}

async function waitForUploadRead(worker) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(worker.origin + '/test/upload-read');
    if (await response.json()) return;
    await delay(50);
  }
  assert.fail('The Worker did not start reading the fixture upload.');
}

function refresh(worker, registration, refreshToken) {
  return fetch(worker.origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
    grant_type: 'refresh_token', client_id: registration.clientId, refresh_token: refreshToken,
  }) });
}

async function refreshAccess(worker, registration, refreshToken) {
  const response = await refresh(worker, registration, refreshToken);
  assert.equal(response.status, 200);
  return (await response.json()).access_token;
}

async function fixtureGet(worker, path) {
  const response = await fetch(`${worker.origin}/v1/fixture${path}`, {
    headers: { Authorization: `Bearer ${worker.fixtureKey}` },
  });
  assert.equal(response.status, 200);
  return response.json();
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
