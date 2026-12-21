import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { actionRegistry } from '@activity-logger/core';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

test('the installed phone and existing OAuth clients retain the release bindings', async () => {
  const config = JSON.parse(await readFile('wrangler.deploy.example.jsonc', 'utf8'));
  assert.equal(config.name, 'activity-logger-agent-access');
  assert.equal(config.main, 'src/index.ts');
  assert.equal(config.vars.PUBLIC_ORIGIN, 'https://activity-logger-agent-access.franvidicek.workers.dev');
  assert.equal(config.vars.GRAPH_ACTIONS_ENABLED, 'false');
  assert.equal(config.vars.LIBRARY_ENABLED, 'false');
  assert.equal(config.vars.AI_ENRICHMENT_ENABLED, 'false');
  assert.equal(config.vars.SEARCH_RECALL_CONFIG, '');
  assert.equal(config.vars.PLAYBOOKS_ENABLED, 'false');
  assert.equal(config.vars.RELEASE_SYNC_JOURNAL, 'primary-journal');
  assert.equal(config.vars.RELEASE_SYNC_READS, 'true');
  assert.equal(config.vars.RELEASE_SYNC_STAGING, 'true');
  assert.equal(config.d1_databases.find(d => d.binding === 'RELEASE_SYNC')?.database_name,
    'activity-logger-release-sync');
  assert.ok(config.kv_namespaces.some(k => k.binding === 'OAUTH_KV'));
});

test('one MCP connection retains D1 approval across restart while graph readers get projections only',
  { timeout: 180000 }, async t => {
    const { worker, db } = await startGraph(t, { tenantSync: true });
    const { origin } = worker;
    const client = await registerClient(origin);
    const owner = await authorize(t, worker, client,
      'notes:synced-query notes:synced-write graph:read graph:read-secret graph:write schema:write ui:context',
      { grantSecret: true });
    const reader = await authorize(t, worker, client, 'graph:read ui:context');
    const headers = as => ({ Authorization: 'Bearer ' + as.tokens.access_token, 'Content-Type': 'application/json' });
    const names = tools => tools.map(tool => tool.name);
    for (const agent of [reader, owner]) {
      const { tools } = await agent.client.listTools();
      assert.deepEqual((await agent.client.listTools()).tools, tools);
      for (const { name, outputSchema } of tools) {
        assert.equal(outputSchema.type, 'object', name);
        for (const variant of outputSchema.oneOf ?? outputSchema.anyOf ?? [outputSchema])
          assert.equal(variant.additionalProperties, false, name);
      }
      const discovery = await fetch(origin + '/v2/actions', { headers: headers(agent) });
      assert.equal(discovery.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(names((await discovery.json()).actions), names(tools).filter(n => actionRegistry.has(n)));
      if (agent === owner) {
        assert.deepEqual(names(tools).filter(n => !actionRegistry.has(n)).sort(),
          ['create_synced_note', 'edit_synced_note', 'get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
      }
    }
    const query = onlyText(await owner.call('request_synced_notes',
      { from: '2026-11-28', to: '2026-11-28', time_zone: 'UTC' }));
    assert.equal(query.status, 'pending');
    const review = await submitApproval(query.approval_url, { decision: 'review', code: worker.ownerCode });
    const proof = (await review.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(proof);
    assert.equal((await submitApproval(query.approval_url, { decision: 'approve', proof })).status, 200);
    const frozen = async () => onlyText(await owner.call('list_synced_notes', { execution_id: query.execution_id }));
    const page = await frozen();
    assert.equal(page.notes.length, 2);
    const accepted = onlyText(await owner.call('get_synced_notes',
      { execution_id: query.execution_id, refs: [page.notes[0].ref] })).notes[0];
    assert.match(accepted.text, /^Saved /);

    const write = async (name, input) =>
      onlyText(await owner.call(name, { ...input, operation_id: randomUUID() }));
    const create = async (is_secret = false) => (await write('entity_create', { is_secret })).entity_id;
    const source = await create(), hidden = await create(true);
    const views = [await create(), await create()];
    const payload = 'payload-' + randomUUID(), body = 'container-' + randomUUID();
    const range = { start_utf16: 0, end_utf16: 0, base_revision: 0 };
    await write('text_patch', { ...range, entity_id: hidden, text: body });
    // Work on a disposable graph copy. The activated journal stays on D1.
    await write('text_patch', { ...range, entity_id: source, text: accepted.text });
    const rule = await write('text_promote', { ...range, entity_id: source, base_revision: 1, end_utf16: 5 });
    const target_id = rule.span_entity_id;
    for (const consumer_id of [...views, hidden])
      await write('container_transclude', { consumer_id, target_id });
    await write('text_patch', { entity_id: source, base_revision: 2, start_utf16: 1, end_utf16: 2, text: 'Ω' });
    for (const container_id of views) {
      const resolved = onlyText(await owner.call('container_resolve', { container_id }));
      assert.equal(resolved.transclusions[0].plain_text, 'SΩved');
    }
    const secret = await write('text_promote', { entity_id: source, base_revision: 3,
      start_utf16: 1, end_utf16: 2, is_secret: true, label: '#secret' });
    const policy = await create(), business = await create(), personal = await create();
    await write('schema_apply', { trait_name: 'runner.quota', schema: { type: 'number' } });
    for (const container_id of views)
      await write('resolver_slot_upsert', { container_id, slot_key: 'run', target_entity_id: policy });
    for (const [sort_order, entity_id] of [business, personal].entries()) {
      await write('edge_upsert', { source_id: policy, target_id: entity_id, relation_type: 'runner_candidate', sort_order });
      await write('trait_set', { entity_id, trait_name: 'runner.quota', data: 1 });
    }
    const trait_name = 'runner.detail';
    await write('schema_apply', { trait_name, schema: { type: 'string' } });
    await write('trait_set', { entity_id: personal, trait_name, data: payload, is_secret: true });
    await write('schema_apply', { trait_name, schema: {} });
    await write('schema_rollback', { trait_name, target_version: 1 });
    assert.equal(onlyText(await owner.call('text_read', { entity_id: hidden })).plain_text, body);
    assert.equal(onlyText(await owner.call('text_read', { entity_id: source })).plain_text, accepted.text.replace('Saved', 'SΩved'));
    assert.equal(onlyText(await owner.call('trait_list', { entity_id: personal, trait_names: [trait_name] })).traits[0].data, payload);

    // Also look for the actual stored snapshots in common wire encodings.
    const snapshots = await db.query('SELECT snapshot_bytes FROM entity_text_streams');
    assert.ok(snapshots.rowCount >= 2);
    const forbidden = [body, payload, 'Ω', hidden, secret.span_id, secret.span_entity_id];
    for (const { snapshot_bytes: bytes } of snapshots.rows)
      forbidden.push(bytes.toString('base64'), bytes.toString('hex'), JSON.stringify([...bytes]));
    function safe(value) {
      const wire = typeof value === 'string' ? value : JSON.stringify(value);
      for (const marker of forbidden)
        assert.ok(!wire.includes(marker), 'private marker exposed');
      assert.doesNotMatch(wire, /snapshot_?bytes|update_?bytes|anchor_?json|crdt_?bytes|loro_?snapshot/i);
    }
    const calls = {
      entity_get: { entity_id: source },
      graph_batch_read: { entity_ids: [source, personal, ...views], include_edges: true, include_lazy: true },
      graph_search: { text_query: payload },
      trait_list: { entity_id: personal },
      edge_traverse: { entity_id: source, direction: 'both', max_depth: 3 },
      schema_list: {},
      resolver_slot_list: { container_id: views[0] },
      text_read: { entity_id: source },
      text_search: { query: 'Ω' },
      container_backlinks: { entity_id: target_id },
      container_deletion_impact: { container_id: source },
      container_resolve: { container_id: views[0] },
      view_compile: { view_id: views[0] },
      view_preview_diff: { view_ids: views, edits: [{ entity_id: business, quota: 0 }] },
      get_ui_context: {},
    };
    assert.deepEqual(names((await reader.client.listTools()).tools), Object.keys(calls).sort());
    for (const [name, input] of Object.entries(calls)) {
      const rpc = await reader.call(name, input);
      safe(rpc);
      const result = onlyText(rpc);
      assert.deepEqual(actionRegistry.get(name).outputSchema.parse(result), result);
      const response = await fetch(origin + '/v2/actions/' + name, {
        method: 'POST', headers: headers(reader), body: JSON.stringify(input),
      });
      assert.equal(response.status, 200, name);
      const wire = await response.text();
      safe(wire);
      assert.deepEqual(JSON.parse(wire), result, name);
      if (name === 'text_read') assert.equal(result.plain_text, accepted.text.replace('Saved', 'S[REDACTED]ved'));
      if (name === 'view_preview_diff') {
        assert.deepEqual(result.changes.map(c => c.after.view_id), views);
        for (const { before, after } of result.changes) {
          assert.equal(before.slots[0].runner_id, business);
          assert.equal(after.slots[0].runner_id, personal);
          assert.equal(after.slots[0].detail, null);
        }
        const full = onlyText(await owner.call(name, input));
        assert.deepEqual(full.changes.map(c => c.after.slots[0].detail), [payload, payload]);
      }
      if (name === 'graph_search') assert.deepEqual(result.matches, []);
      if (name === 'text_search') assert.deepEqual(result.results, []);
    }
    for (const uri of ['activity://schemas', 'activity://ui/focus']) {
      const resource = await reader.client.readResource({ uri });
      safe(resource);
      assert.equal(resource.contents[0].mimeType, 'application/json');
      assert.deepEqual(JSON.parse(resource.contents[0].text),
        onlyText(await reader.call(uri.endsWith('schemas') ? 'schema_list' : 'get_ui_context', {})));
    }
    const denied = await reader.call('text_read', { entity_id: hidden });
    assert.equal(denied.isError, true);
    safe(denied);
    for (const route of ['/v2/sync', '/v2/sync?after=1']) {
      const response = await fetch(origin + route, { headers: headers(reader) });
      assert.equal(response.status, 200);
      safe(await response.text());
    }

    const impact = onlyText(await owner.call('container_deletion_impact', { container_id: source }));
    assert.equal(impact.impacted_items.find(i => i.entity_id === target_id).consumers.length, 3);
    const retired = await write('container_retire', { container_id: source,
      base_revision: impact.base_revision, impact_token: impact.impact_token,
      decisions: [{ entity_id: target_id, action: 'keep_standalone' }] });
    assert.equal(retired.status, 'retired');
    await worker.start({ RELEASE_SYNC_STAGING: 'true' });
    const replay = await frozen();
    safe(replay);
    assert.deepEqual(replay, page);
    for (const container_id of views) {
      const compiled = onlyText(await reader.call('view_compile', { view_id: container_id }));
      assert.equal(compiled.view.slots[0].runner_id, business);
      const resolved = await reader.call('container_resolve', { container_id });
      safe(resolved);
      const [link] = onlyText(resolved).transclusions;
      assert.equal(link.canonical_entity_id, target_id);
      assert.equal(link.plain_text, 'S[REDACTED]ved');
    }
    const start = await fetch(origin + '/v1/journal-staging/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        Authorization: 'Bearer ' + randomBytes(32).toString('hex') },
      body: JSON.stringify({ installationId: randomUUID() }),
    });
    // An activated D1 journal must refuse a second installation.
    assert.equal(start.status, 409);
    assert.equal((await start.json()).error, 'journal_unavailable');
    for (const path of ['/v1/fixture', '/v1/staging-fixture', '/v2/mcp'])
      assert.equal((await fetch(origin + path)).status, 404);
    await db.query("UPDATE connection_policies SET scopes=ARRAY['graph:read'] WHERE 'graph:read-secret'=ANY(scopes)");
    assert.ok(!(await owner.client.listTools()).tools.some(tool => tool.name === 'text_patch'));
    for (const name of ['trait_list', 'view_preview_diff', 'graph_search', 'container_resolve', 'text_search']) {
      const result = await owner.call(name, calls[name]);
      safe(result);
      assert.deepEqual(onlyText(result), onlyText(await reader.call(name, calls[name])));
    }
    const downgraded = await owner.call('text_read', { entity_id: target_id });
    safe(downgraded);
    assert.equal(onlyText(downgraded).plain_text, 'S[REDACTED]ved');
  });
