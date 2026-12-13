import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

test('hybrid container HTTP and MCP share visibility, impact checks and receipts', {
  timeout: 120000,
}, async (t) => {
  const { worker, db } = await startGraph(t, { textStreams: true });
  const { origin } = worker;
  const registration = await registerClient(origin);
  const writer = await authorize(t, worker, registration, 'graph:read graph:write');
  const owner = await authorize(t, worker, registration, 'graph:read graph:write graph:read-secret', {
    grantSecret: true,
  });
  const headers = (as) => ({
    Authorization: 'Bearer ' + as.tokens.access_token,
    'Content-Type': 'application/json',
  });
  const post = (name, input, as = owner) =>
    fetch(origin + '/v2/actions/' + name, {
      method: 'POST',
      headers: headers(as),
      body: JSON.stringify(input),
    });
  const op = () => ({ operation_id: crypto.randomUUID() });
  const discovery = await (await fetch(origin + '/v2/actions', { headers: headers(owner) })).json();
  const tools = (await owner.client.listTools()).tools;
  const names = [
    'container_backlinks',
    'container_deletion_impact',
    'container_fork',
    'container_resolve',
    'container_retire',
    'container_transclude',
  ];
  for (const items of [tools, discovery.actions]) {
    const actions = items.filter((a) => a.name.startsWith('container_'));
    assert.deepEqual(
      actions.map((a) => a.name),
      names,
    );
    for (const a of actions) {
      assert.equal(a.inputSchema.additionalProperties, false);
      assert.equal(a.outputSchema.type, 'object');
    }
  }
  async function parity(name, input, as = owner) {
    const response = await post(name, input, as);
    assert.equal(response.status, 200, name);
    const data = await response.json();
    const rpc = onlyText(await as.call(name, input));
    assert.deepEqual(data, rpc);
    if (['retired', 'transcluded', 'forked'].includes(data.status))
      assert.ok(response.headers.get('X-Sync-Seq'));
    if (data.status === 'stale_impact') assert.equal(response.headers.get('X-Sync-Seq'), null);
    return data;
  }
  const create = async (is_secret = false) =>
    (await parity('entity_create', { ...op(), is_secret })).entity_id;
  const container_id = await create(),
    view = await create(),
    other = await create(),
    hidden = await create(true);
  const target = { container_id };
  const range = { entity_id: container_id, start_utf16: 0, end_utf16: 0 };
  await parity('text_patch', { ...range, ...op(), text: 'aΩb', base_revision: 0 });
  const secret = await parity('text_promote', {
    ...range,
    ...op(),
    base_revision: 1,
    start_utf16: 1,
    end_utf16: 2,
    is_secret: true,
    label: 'private',
  });
  const promoted = await parity('text_promote', { ...range, ...op(), base_revision: 2, end_utf16: 3 });
  const target_id = promoted.span_entity_id;
  const link = (consumer_id) => parity('container_transclude', { ...op(), consumer_id, target_id });
  await link(view);
  await link(hidden);
  const visible = await parity('container_resolve', { container_id: view }, writer);
  assert.equal(visible.transclusions[0].plain_text, 'a[REDACTED]b');
  assert.deepEqual(visible, await parity('container_resolve', { container_id: view, streamer_mode: true }));
  const refs = await parity('container_backlinks', { entity_id: target_id }, writer);
  assert.deepEqual(refs.backlinks.map((r) => r.consumer_id).sort(), [view, container_id].sort());
  const inspect = () => parity('container_deletion_impact', target);
  const limited = await parity('container_deletion_impact', target, writer);
  assert.equal(limited.impacted_items[0].consumers.length, 1);
  for (const value of [
    hidden,
    secret.span_id,
    secret.span_entity_id,
    'private',
    'Ω',
    'snapshot_bytes',
    'anchor_json',
  ]) {
    assert.ok(!JSON.stringify([visible, refs, limited]).includes(value));
  }
  assert.equal(
    (await post('entity_delete?sync=1', { ...op(), entity_id: container_id, base_revision: 1 })).status,
    409,
  );
  const copy = await parity('container_fork', { ...op(), target_id });
  assert.equal((await parity('text_read', { entity_id: copy.entity_id }, writer)).plain_text, 'a[REDACTED]b');
  const before = await inspect();
  const commit = {
    ...op(),
    container_id,
    impact_token: before.impact_token,
    base_revision: 1,
    decisions: [{ entity_id: target_id, action: 'keep_standalone' }],
  };
  assert.equal((await post('container_retire', commit, writer)).status, 403);
  assert.equal((await writer.call('container_retire', commit)).isError, true);
  await link(other);
  assert.equal((await parity('container_retire', commit)).status, 'stale_impact');
  assert.equal(
    (await db.query('SELECT 1 FROM sync_log WHERE operation_id=$1', [commit.operation_id])).rowCount,
    0,
  );
  const fresh = { ...commit, impact_token: (await inspect()).impact_token };
  const retired = await parity('container_retire', fresh);
  assert.equal(retired.status, 'retired');
  assert.deepEqual(await parity('container_retire', fresh), retired);
  assert.equal((await parity('text_read', { entity_id: target_id }, writer)).plain_text, 'a[REDACTED]b');
});
