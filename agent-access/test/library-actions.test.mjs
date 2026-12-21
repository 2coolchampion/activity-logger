import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encode } from 'fast-png';
import { startGraph } from './graph-worker.mjs';
import { editPhoneNote, recoverPhoneEdit, stagePhoneNote } from './phone-note.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

test('The library shares OAuth, strict HTTP/MCP receipts, DO notifications and private R2 access', { timeout: 150000 }, async t => {
  const staging = journal => ({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal });
  const enabled = 'legacy-library-on', disabled = 'legacy-library-off';
  const { worker, db } = await startGraph(t, { library: true, vars: staging(enabled) });
  await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
    `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${enabled}', 0), ('${disabled}', 0)`);
  const { origin } = worker;
  const registration = await registerClient(origin);
  const connect = (scope, options) => authorize(t, worker, registration, scope, options);
  const writer = await connect('media:write', { grantMedia: true });
  assert.deepEqual((await writer.client.listTools()).tools.map(tool => tool.name), ['media_stage']);
  const agent = await connect('graph:read graph:write media:write notes:synced-query',
    { grantMedia: true, providers: true, admin: true });
  for (const grant of ['grant_media','grant_providers','grant_candy_admin'])
    assert.ok(agent.consentHtml.includes(grant));
  const { tools } = await agent.client.listTools();
  assert.ok(tools.some(tool => tool.name === 'candy_configure'));
  assert.ok(!tools.some(tool => tool.name === 'read_skill'));
  assert.ok(!agent.consentHtml.includes('grant_playbooks'));
  assert.equal(tools.find(tool => tool.name === 'media_stage').outputSchema.additionalProperties, false);
  const headers = { Authorization: 'Bearer ' + agent.tokens.access_token, 'Content-Type': 'application/json' };
  const post = (name, args) => fetch(origin + '/v2/actions/' + name,
    { method: 'POST', headers, body: JSON.stringify(args) });
  const get = path => fetch(origin + path, { headers });
  const session = await fetch(origin + '/v2/session/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: worker.ownerCode }),
  });
  const owner = { Origin: origin, Cookie: session.headers.get('set-cookie').split(';')[0] };
  const discovery = await (await fetch(origin + '/v2/actions', { headers: owner })).json();
  assert.ok(discovery.actions.some(a => a.name === 'import_text'));
  assert.ok(!discovery.actions.some(a => ['media_stage','candy_configure'].includes(a.name)));
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/v2/sync/ws', { headers: owner });
  t.after(() => socket.close());
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
  const tick = once(socket, 'message', { signal: AbortSignal.timeout(15000) });
  const source = { source_id: 'fixture', source_version: '1', captured_at: new Date().toISOString() };
  const input = { operation_id: crypto.randomUUID(), ...source, text: 'synthetic čćžšđ' };
  const receipt = onlyText(await agent.call('import_text', input));
  assert.equal(JSON.parse((await tick)[0].data).type, 'sync_tick');
  socket.close();
  assert.deepEqual(await (await post('import_text', input)).json(), receipt);
  assert.equal((await post('import_text', { ...input, text: 'changed' })).status, 409);
  assert.equal((await post('import_text', { ...input, extra: 1 })).status, 400);
  assert.equal((await agent.call('import_text', { ...input, extra: 1 })).isError, true);

  const bytes = encode({ width: 1, height: 1, data: new Uint8Array([0,0,255,255]) });
  const stage = async () => onlyText(await agent.call('media_stage', {
    operation_id: crypto.randomUUID(), size: bytes.length, mime: 'image/png',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }));
  const put = (signed, body) => fetch(origin + new URL(signed.put_url).pathname, {
    method: 'PUT', headers: signed.headers, body,
  });
  const attach = signed => ({ ...source, source_id: crypto.randomUUID(),
    upload_id: signed.upload_id, operation_id: crypto.randomUUID() });
  const bad = await stage();
  assert.equal((await put(bad, new Uint8Array(bytes.length))).status, 200);
  assert.ok(!(await post('media_finalize', attach(bad))).ok);
  const signed = await stage();
  const args = attach(signed);
  assert.ok(!(await post('media_finalize', args)).ok);
  assert.equal((await put(signed, bytes)).status, 200);
  assert.equal((await put(signed, bytes)).status, 412);
  const [a,b] = await Promise.all([post('media_finalize', args),post('media_finalize', args)]);
  assert.equal(a.status, 200);
  const result = await a.json();
  assert.deepEqual(await b.json(), result);
  assert.ok(result.job_id);
  const { entity_id } = result;
  for (let retry = 0; retry < 50; retry++) {
    const { item } = await (await post('source_get', { entity_id })).json();
    if (item.status !== 'pending') break;
    await delay(100);
  }
  const { item } = onlyText(await agent.call('source_get', { entity_id }));
  assert.equal(item.visual?.style, 'paper');
  const media = async variant => onlyText(await agent.call('media_read', { entity_id, variant }));
  const { url } = await media('original');
  assert.ok(url.startsWith('/v2/media/'));
  assert.deepEqual(new Uint8Array(await (await get(url)).arrayBuffer()), bytes);
  const preview = (await media('webp')).url;
  assert.equal((await get(preview)).headers.get('Content-Type'), 'image/webp');
  assert.equal((await get(preview)).headers.get('cache-control'), 'private, no-store');
  const shared = await stage();
  assert.equal((await put(shared, bytes)).status, 200);
  const other = await (await post('media_finalize', attach(shared))).json();
  assert.ok(other.entity_id && other.entity_id !== entity_id);
  const second = onlyText(await agent.call('media_read', { entity_id: other.entity_id, variant: 'webp' }));
  await db.query('UPDATE entities SET is_secret=true WHERE entity_id=$1', [entity_id]);
  assert.ok(!(await get(preview)).ok);
  assert.ok(!(await get(url)).ok);
  assert.ok(!(await post('media_finalize', args)).ok);
  assert.equal((await get(second.url)).status, 200);
  await db.query('UPDATE entities SET deleted_at=now() WHERE entity_id=$1', [entity_id]);
  assert.equal((await get(second.url)).status, 200);
  await t.test('legacy journal with the library enabled', t => checkLegacyJournal(t, worker, registration, enabled, agent));
  await db.query('UPDATE connection_policies SET revoked_at=now()');
  assert.ok(!(await post('import_text', input)).ok);
  await worker.start({ ...staging(disabled), LIBRARY_ENABLED: 'false' });
  const legacy = await connect('notes:synced-query graph:read');
  const names = (await legacy.client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('entity_get') && !names.includes('source_list'));
  await t.test('legacy journal with the library disabled', t => checkLegacyJournal(t, worker, registration, disabled, legacy));
});

async function checkLegacyJournal(t, worker, registration, journal, other) {
  const phone = await stagePhoneNote(worker, journal);
  const editor = await authorize(t, worker, registration, 'notes:synced-query notes:synced-write',
    { connectionLabel: 'MacBook Air' });
  const request = async (client = editor) => onlyText(await client.call('request_synced_notes', {
    from: '2025-05-10', to: '2025-05-10', time_zone: 'Europe/Zagreb',
  }));
  async function approve(decision) {
    const query = await request();
    assert.equal(query.status, 'pending');
    const pending = await editor.call('list_synced_notes', { execution_id: query.execution_id });
    assert.deepEqual(onlyText(pending), { status: 'pending' });
    const review = await submitApproval(query.approval_url, { decision: 'review', code: worker.ownerCode });
    const proof = (await review.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(proof);
    const response = await submitApproval(query.approval_url, { decision, proof });
    assert.equal(response.status, 200);
    if (decision === 'grant') assert.match(await response.text(), /30 days|30-day/);
    return query;
  }
  async function read({ execution_id }, revision, text) {
    const page = onlyText(await editor.call('list_synced_notes', { execution_id }));
    assert.equal(page.status, 'approved');
    assert.equal(page.notes.length, 1);
    assert.equal(page.notes[0].revision, revision);
    const { ref } = page.notes[0];
    const details = onlyText(await editor.call('get_synced_notes', { execution_id, refs: [ref] }));
    assert.deepEqual(details.notes, [{ ref, note_id: phone.phoneNoteId, revision, text }]);
  }

  const once = await approve('approve');
  await read(once, 1, 'Typed on Android phone.');
  const edit = await editPhoneNote(editor, phone.phoneNoteId);
  await read(await approve('grant'), 2, 'Typed on Android phone. Polished on MacBook Air.');
  await recoverPhoneEdit(editor, phone, edit);
  const fresh = await request();
  assert.equal(fresh.status, 'approved');
  assert.equal((await request(other)).status, 'pending');
  await read(fresh, 3, 'Typed on Android phone. Polished on MacBook Air. Updated on phone.');
  await read(once, 1, 'Typed on Android phone.');
}
