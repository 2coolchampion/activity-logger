import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { encode, decode } from 'fast-png';
import { startGraph } from './graph-worker.mjs';
import { authorize, authorizeTools, onlyText, registerClient } from './query-worker.mjs';

test('The Playbook module filters the shared registry and rechecks live Canvas and skill delivery', { timeout: 150000 }, async t => {
  const { worker, db } = await startGraph(t, { library: true, vars: { PLAYBOOKS_ENABLED: 'true' } });
  const { origin } = worker;
  const registration = await registerClient(origin);
  const connect = (scope, options) => authorize(t, worker, registration, scope, options);
  const reader = await connect('graph:read graph:write', { providers: true, admin: true });
  const full = await connect('graph:read graph:write graph:read-secret ui:context ui:control media:write',
    { grantSecret: true, grantMedia: true, playbooks: true });
  const executor = 'authorize_skill_deployment';
  const capture = 'capture_canvas';
  const { tools } = await full.client.listTools();
  assert.ok(full.consentHtml.includes('grant_playbooks'));
  assert.ok(tools.some(a => a.name === executor));
  assert.ok(!tools.some(a => ['candy_configure', 'candy_history', 'candy_generate', 'playbook_define'].includes(a.name)));
  assert.equal(tools.find(a => a.name === capture).outputSchema.additionalProperties, false);
  const restricted = (await reader.client.listTools()).tools;
  assert.ok(restricted.some(a => a.name === 'read_skill'));
  assert.ok(!restricted.some(a => [capture, executor, 'sensor_refresh'].includes(a.name)));

  const loginWith = allow_playbooks => fetch(origin + '/v2/session/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: worker.ownerCode, allow_secret: true, allow_playbooks,
      allow_media: true, allow_providers: true, allow_candy_admin: true }),
  });
  const ownerHeaders = async allow => {
    const login = await loginWith(allow);
    assert.equal(login.status, 200);
    return { Origin: origin, Cookie: login.headers.get('set-cookie').split(';')[0] };
  };
  const withoutExecution = await ownerHeaders(false);
  const owner = await ownerHeaders(true);
  const bearer = agent => ({ Authorization: 'Bearer ' + agent.tokens.access_token });
  const post = (name, input = {}, headers = owner) => fetch(origin + '/v2/actions/' + name, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const discovery = await (await fetch(origin + '/v2/actions?sync=1', { headers: owner })).json();
  const limited = await (await fetch(origin + '/v2/actions?sync=1', { headers: withoutExecution })).json();
  for (const name of ['playbook_define', 'candy_generate', 'candy_propose']) {
    assert.ok(discovery.actions.some(a => a.name === name), name);
    assert.ok(!limited.actions.some(a => a.name === name), name);
  }
  assert.equal(discovery.actions.find(a => a.name === capture).sensitivity, 'secret-aware');

  const write = async (name, input) => {
    const response = await post(name, { operation_id: crypto.randomUUID(), ...input });
    assert.equal(response.status, 200, name);
    return response.json();
  };
  const { entity_id } = await write('entity_create', {});
  for (const [trait_name, type, data] of [
    ['#skill', 'object', { name: 'demo', version: '1', description: 'fixture', triggers: ['demo'] }],
    ['skill.content', 'string', 'Synthetic instructions'],
  ]) {
    await write('schema_apply', { trait_name, schema: { type } });
    assert.equal((await write('trait_set', { entity_id, trait_name, data })).status, 'set');
  }
  const skill = { skill_id: entity_id };
  const live = onlyText(await reader.call('read_skill', skill));
  assert.ok(live.document.includes('Synthetic instructions'));
  assert.deepEqual(live, await (await post('read_skill', skill, bearer(reader))).json());
  const target = { ...skill, destination: 'harness' };
  assert.equal((await post(executor, target, bearer(reader))).status, 404);
  const granted = onlyText(await full.call(executor, target));
  assert.equal(granted.digest, live.digest);
  assert.equal((await (await post(executor, target, bearer(full))).json()).source_revision, granted.source_revision);

  // Two differently protected attachments of the same blob. Neither may
  // contribute bytes to the image and only the permitted one gets a slot.
  const bytes = encode({ width: 1, height: 1, data: Uint8Array.of(255,0,255,255) });
  const attach = async () => {
    const signed = onlyText(await full.call('media_stage', {
      operation_id: crypto.randomUUID(), size: bytes.length, mime: 'image/png',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }));
    const put = await fetch(origin + new URL(signed.put_url).pathname, {
      method: 'PUT', headers: signed.headers, body: bytes,
    });
    assert.equal(put.status, 200);
    return onlyText(await full.call('media_finalize', {
      operation_id: crypto.randomUUID(), source_id: crypto.randomUUID(), source_version: '1',
      captured_at: new Date().toISOString(), upload_id: signed.upload_id,
    })).entity_id;
  };
  const hidden = await attach();
  const visible = await attach();
  await db.query('UPDATE entities SET is_secret=true WHERE entity_id=$1', [hidden]);
  const denied = async agent => {
    const result = await agent.call(capture, {});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.ok(!JSON.stringify(result.content).includes('data_base64'));
  };
  await denied(full);
  const tab = crypto.randomUUID();
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/v2/presence/ws?tab=' + tab, { headers: owner });
  t.after(() => socket.close());
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
  const snapshot = {
    mode: 'focus', filtered: false, streamer_mode: false, scope: 'global', focus: [entity_id],
    visible: [entity_id, hidden, visible], local_only: false, local: [], peek: null, selection: null,
  };
  const beat = async (changes, ws = socket) => {
    const ack = once(ws, 'message', { signal: AbortSignal.timeout(10000) });
    ws.send(JSON.stringify({ snapshot: changes === null ? null : { ...snapshot, ...changes } }));
    await ack;
  };
  await beat({});
  const image = onlyText(await full.call(capture, {}));
  const decoded = decode(Buffer.from(image.data_base64, 'base64'));
  assert.deepEqual([image.mime_type, decoded.width, decoded.height], ['image/png', image.width, image.height]);
  const response = await post(capture, {}, bearer(full));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.ok((await response.json()).data_base64 === image.data_base64);
  assert.equal((await post(capture + '?streamer_mode=1', {}, bearer(full))).status, 404);
  await beat({ visible: [entity_id, visible] });
  assert.ok(onlyText(await full.call(capture, {})).data_base64 === image.data_base64);
  assert.equal((await full.call(capture, { svg: '<svg onload="bad()"/>' })).isError, true);
  const changing = await authorizeTools(t, worker, full.tokens.access_token, { 'X-Fixture-Privacy': 'toggle' });
  await denied(changing);
  await beat({ streamer_mode: true });
  await denied(full);
  assert.equal((await post(executor, target, bearer(full))).status, 404);
  await beat(null);
  assert.equal((await post(executor, target, bearer(full))).status, 404);
  const other = new WebSocket(origin.replace('http:', 'ws:') + '/v2/presence/ws?tab=' + crypto.randomUUID(),
    { headers: owner });
  t.after(() => other.close());
  await once(other, 'open', { signal: AbortSignal.timeout(10000) });
  await beat({}, other);
  await denied(full);
  assert.equal((await post(executor, target, bearer(full))).status, 404);
  await beat({});
  assert.equal((await post(executor, target, bearer(full))).status, 200);
  const command = once(socket, 'message', { signal: AbortSignal.timeout(10000) });
  assert.equal(onlyText(await full.call('focus_ui_entities', { entity_ids: [entity_id] })).status, 'dispatched');
  await command;
  await denied(full);
  await beat({});
  await db.query('UPDATE entities SET is_secret=true WHERE entity_id=$1', [entity_id]);
  await denied(full);
  assert.equal((await full.call('read_skill', skill)).isError, true);
});
