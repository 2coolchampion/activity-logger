import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

test('T11 HTTP and MCP resolve the same visible runner policies without recording previews', {
  timeout: 120000,
}, async (t) => {
  const { worker, db } = await startGraph(t);
  const registration = await registerClient(worker.origin);
  const reader = await authorize(t, worker, registration, 'graph:read');
  const editor = await authorize(t, worker, registration, 'schema:write');
  const owner = await authorize(t, worker, registration, 'graph:read graph:write graph:read-secret', {
    grantSecret: true,
  });
  async function post(as, name, input) {
    return fetch(worker.origin + '/v2/actions/' + name, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + as.tokens.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  async function parity(as, name, input) {
    const response = await post(as, name, input);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('X-Sync-Seq'), null);
    const data = await response.json();
    assert.deepEqual(onlyText(await as.call(name, input)), data);
    return data;
  }
  async function write(name, input, as = owner) {
    const response = await post(as, name, { ...input, operation_id: crypto.randomUUID() });
    assert.equal(response.status, 200, name);
    const result = await response.json();
    assert.ok(!['not_found', 'conflict'].includes(result.status), name);
    return result;
  }
  const create = async (is_secret = false) => (await write('entity_create', { is_secret })).entity_id;
  const views = [await create(), await create()];
  const policy = await create();
  const hidden = await create(true);
  const business = await create();
  const personal = await create();
  for (const [trait_name, type] of [['runner.quota', 'number'], ['runner.detail', 'string']])
    await write('schema_apply', { trait_name, schema: { type } }, editor);
  for (const container_id of views)
    await write('resolver_slot_upsert', { container_id, slot_key: 'run', target_entity_id: policy });
  for (const [sort_order, entity_id] of [hidden, business, personal].entries()) {
    await write('edge_upsert', {
      source_id: policy, target_id: entity_id, relation_type: 'runner_candidate', sort_order,
    });
    await write('trait_set', { entity_id, trait_name: 'runner.quota', data: 1 });
  }
  await write('trait_set', {
    entity_id: personal, trait_name: 'runner.detail', is_secret: true, data: 'Private workspace',
  });
  const counts = async () => (await db.query(
    'SELECT (SELECT count(*) FROM action_operations) AS receipts, (SELECT count(*) FROM sync_log) AS events',
  )).rows;
  const initial = await counts();
  const input = { view_id: views[0] };
  assert.equal((await post(editor, 'view_compile', input)).status, 403);
  assert.equal((await post(reader, 'view_compile', { ...input, readSecrets: true })).status, 400);
  const baseline = await parity(reader, 'view_compile', input);
  assert.equal(baseline.view.slots[0].runner_id, business);
  assert.equal((await parity(owner, 'view_compile', input)).view.slots[0].runner_id, hidden);
  assert.deepEqual(await parity(owner, 'view_compile', { ...input, streamer_mode: true }), baseline);
  const preview = { view_ids: views, edits: [hidden, business].map(entity_id => ({ entity_id, quota: 0 })) };
  const diff = await parity(reader, 'view_preview_diff', preview);
  assert.deepEqual(diff.changes.map(c => c.after.view_id), views);
  for (const { before, after } of diff.changes) {
    assert.equal(before.slots[0].runner_id, business);
    assert.equal(after.slots[0].runner_id, personal);
    assert.equal(after.slots[0].detail, null);
  }
  assert.ok(!JSON.stringify(diff).includes(hidden));
  assert.ok(JSON.stringify(await parity(owner, 'view_preview_diff', preview)).includes('Private workspace'));
  assert.deepEqual(await parity(owner, 'view_preview_diff', { ...preview, streamer_mode: true }), diff);
  assert.deepEqual(await parity(reader, 'view_compile', input), baseline);
  assert.deepEqual(await counts(), initial);
  await write('trait_set', { entity_id: business, trait_name: 'runner.quota', data: 0, base_revision: 1 });
  for (const { after } of diff.changes)
    assert.deepEqual((await parity(reader, 'view_compile', { view_id: after.view_id })).view, after);
});
