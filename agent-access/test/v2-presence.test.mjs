import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

test('UiPresenceDO routes only to the active owner tab without graph mutations', { timeout: 120000 }, async t => {
  const { worker, db } = await startGraph(t, { tenantSync: true });
  const { origin } = worker;
  const grant = async (scope, secret = false) =>
    authorize(t, worker, await registerClient(origin), scope, { grantSecret: secret });
  const reader = await grant('graph:read ui:context');
  const full = await grant('graph:read graph:read-secret ui:context ui:control', true);
  const controller = await grant('ui:control');
  const login = await fetch(origin + '/v2/session/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: worker.ownerCode, allow_secret: true }),
  });
  const headers = { Origin: origin, Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const post = (name, input = {}, agent) => fetch(origin + '/v2/actions/' + name, {
    method: 'POST', body: JSON.stringify(input),
    headers: agent ? { Authorization: 'Bearer ' + agent.tokens.access_token, 'Content-Type': 'application/json' } : headers,
  });
  const create = async is_secret => (await (await post('entity_create', { operation_id: crypto.randomUUID(), is_secret })).json()).entity_id;
  const id = await create(false);
  const secret = await create(true);
  const patch = await post('text_patch', {
    entity_id: id, operation_id: 'seed', base_revision: 0, start_utf16: 0, end_utf16: 0, text: 'abcΩxyz',
  });
  assert.equal(patch.status, 200);
  const promoted = await post('text_promote', {
    entity_id: id, operation_id: 'protect', base_revision: 1, start_utf16: 3, end_utf16: 4,
    label: '#secret', is_secret: true,
  });
  assert.equal(promoted.status, 200);
  const counts = async () => (await db.query(`SELECT (SELECT count(*) FROM entities) AS entities,
    (SELECT count(*) FROM sync_log) AS log, (SELECT count(*) FROM action_operations) AS ops`)).rows;
  const before = await counts();
  const get = 'get_ui_context';
  const focus = 'focus_ui_entities';
  const target = { entity_ids: [id] };
  for (const [agent, expected] of [[controller, [focus]], [reader, [get]], [full, [focus, get]]]) {
    const discovery = await fetch(origin + '/v2/actions', {
      headers: { Authorization: 'Bearer ' + agent.tokens.access_token },
    });
    const { actions } = await discovery.json();
    const { tools } = await agent.client.listTools();
    for (const list of [actions, tools]) {
      const scoped = list.filter(entry => [get, focus].includes(entry.name));
      assert.deepEqual(scoped.map(entry => entry.name), expected);
      for (const entry of scoped) assert.equal(entry.outputSchema.additionalProperties, false);
    }
  }
  assert.equal((await post(get, {}, controller)).status, 403);
  assert.equal((await post(focus, target, reader)).status, 403);
  assert.equal(onlyText(await controller.call(focus, target)).status, 'no_active_tab');
  assert.equal(onlyText(await reader.call(get, {})).status, 'absent');
  const uri = 'activity://ui/focus';
  if (controller.client.getServerCapabilities()?.resources)
    assert.ok(!(await controller.client.listResources()).resources.some(r => r.uri === uri));
  const snapshot = {
    mode: 'focus', filtered: false, streamer_mode: false, scope: 'global',
    focus: [id, secret], visible: [id, secret], peek: 'local:field',
    local: [{ id: 'local:field', is_secret: false }],
    selection: { id: 'local:field', parts: [{ text: 'open', is_secret: false }, { text: 'hidden', is_secret: true }] },
  };
  const heartbeat = (tab, value, as = headers) => fetch(origin + '/v2/presence/heartbeat?tab=' + tab, {
    method: 'POST', headers: as, body: JSON.stringify({ snapshot: value }),
  });
  const connect = async () => {
    const tab = crypto.randomUUID();
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/v2/presence/ws?tab=' + tab,
      { headers: { Origin: origin, Cookie: headers.Cookie } });
    t.after(() => socket.close());
    await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
    return { tab, socket };
  };
  const first = await connect();
  assert.equal((await heartbeat(first.tab, snapshot, { Authorization: 'Bearer ' + full.tokens.access_token })).status, 403);
  assert.equal((await heartbeat(first.tab, snapshot)).status, 204);
  const second = await connect();
  const ack = once(second.socket, 'message', { signal: AbortSignal.timeout(10000) });
  second.socket.send(JSON.stringify({ snapshot }));
  await ack;
  assert.equal((await heartbeat(first.tab, null)).status, 204);
  const result = onlyText(await reader.call(get, {}));
  assert.equal(result.context.selection.excerpt, 'open');
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual((await (await post(get, {}, reader)).json()).context, result.context);
  const resource = await reader.client.readResource({ uri });
  assert.deepEqual(JSON.parse(resource.contents[0].text).context, result.context);
  assert.equal(onlyText(await full.call(get, {})).context.selection.excerpt, 'openhidden');
  assert.equal(onlyText(await controller.call(focus, { entity_ids: [secret] })).status, 'target_unavailable');
  const command = once(second.socket, 'message', { signal: AbortSignal.timeout(10000) });
  assert.equal(onlyText(await controller.call(focus, target)).status, 'dispatched');
  assert.deepEqual(JSON.parse((await command)[0].data), { type: 'focus', ...target });
  assert.equal((await heartbeat(second.tab, { ...snapshot, streamer_mode: true })).status, 204);
  const masked = onlyText(await full.call(get, {}));
  assert.deepEqual(masked.context.focus, [id]);
  assert.equal(masked.context.selection.excerpt, 'open');
  assert.equal(onlyText(await full.call(focus, { entity_ids: [secret] })).status, 'target_unavailable');
  const selection = { id, revision: 2, start_utf16: 2, end_utf16: 6 };
  assert.equal((await heartbeat(second.tab, { ...snapshot, selection })).status, 204);
  const restricted = await reader.call(get, {});
  const projected = await reader.client.readResource({ uri });
  for (const result of [restricted, projected, await (await post(get, {}, reader)).text()]) {
    assert.doesNotMatch(JSON.stringify(result), /Ω|snapshot_?bytes|anchor_?json|update_?bytes/i);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(onlyText(restricted).context.selection.excerpt, 'c[REDACTED]xy');
  assert.deepEqual(JSON.parse(projected.contents[0].text).context, restricted.structuredContent.context);
  assert.equal(onlyText(await full.call(get, {})).context.selection.excerpt, 'cΩxy');
  selection.revision = 1;
  assert.equal((await heartbeat(second.tab, { ...snapshot, selection })).status, 204);
  assert.equal(onlyText(await full.call(get, {})).context.selection, null);
  assert.deepEqual(await counts(), before);
  const closed = once(second.socket, 'close', { signal: AbortSignal.timeout(10000) });
  second.socket.close();
  await closed;
  assert.equal(onlyText(await controller.call(focus, target)).status, 'no_active_tab');
  assert.equal((await heartbeat(first.tab, snapshot)).status, 204);
  await fetch(origin + '/v2/session/logout', { method: 'POST', headers });
  assert.equal(onlyText(await reader.call(get, {})).status, 'absent');
  assert.equal(onlyText(await controller.call(focus, target)).status, 'no_active_tab');
});
