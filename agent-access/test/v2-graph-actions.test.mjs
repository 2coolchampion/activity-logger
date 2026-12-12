import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUiActionClient } from '@activity-logger/core';
import { runCli } from '@activity-logger/core/cli';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

test(
  'scoped Traits and schema rollback share the owner, HTTP, CLI and MCP graph',
  { timeout: 120000 },
  async (t) => {
    const { worker } = await startGraph(t);
    const { origin } = worker;
    const registration = await registerClient(origin);
    const grant = (scope, grantSecret = false) => authorize(t, worker, registration, scope, { grantSecret });
    const reader = await grant('graph:read');
    const writer = await grant('graph:write');
    const editor = await grant('schema:write');
    const reviewer = await grant('schema:write graph:read');
    const trusted = await grant('graph:read graph:read-secret', true);
    const login = await fetch(origin + '/v2/session/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: worker.ownerCode, allow_secret: true }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const ui = createUiActionClient({
      baseUrl: origin,
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...Object.fromEntries(init.headers), Cookie: cookie, Origin: origin },
        }),
    });
    const post = (agent, name, input) =>
      fetch(origin + '/v2/actions/' + name, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + agent.tokens.access_token, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
    const op = () => ({ operation_id: crypto.randomUUID() });
    const mcp = async (agent, name, input) => onlyText(await agent.call(name, input));
    const tools = async (agent) => (await agent.client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(await tools(editor), ['schema_apply', 'schema_rollback']);
    assert.ok(!(await tools(writer)).includes('schema_apply'));
    assert.ok(!(await tools(reader)).includes('trait_set'));
    assert.ok((await tools(reader)).includes('graph_batch_read'));
    const trait_name = 'base.summary';
    const definition = { ...op(), trait_name, schema: { type: 'string' } };
    assert.equal((await post(writer, 'schema_apply', definition)).status, 403);
    assert.equal((await post(reader, 'schema_apply', definition)).status, 403);
    assert.equal((await mcp(editor, 'schema_apply', definition)).active_version, 1);
    for (const properties of [
      JSON.parse('{"__proto__":{"x":1}}'),
      JSON.parse('['.repeat(3000) + '0' + ']'.repeat(3000)),
    ]) {
      const input = { ...op(), trait_name, schema: { properties } };
      const http = await post(editor, 'schema_apply', input);
      assert.equal(http.status, 400);
      assert.equal((await http.json()).error, 'invalid_input');
      const rpc = await fetch(origin + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + editor.tokens.access_token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'schema_apply', arguments: input },
        }),
      });
      assert.equal(rpc.status, 400);
      assert.equal((await rpc.json()).error, 'invalid_input');
    }
    const uri = 'activity://schemas';
    assert.equal(editor.client.getServerCapabilities()?.resources, undefined);
    const discovery = await fetch(origin + '/v2/actions', {
      headers: { Authorization: 'Bearer ' + reader.tokens.access_token },
    });
    const { actions } = await discovery.json();
    assert.deepEqual(
      actions.map((a) => a.name),
      await tools(reader),
    );
    assert.deepEqual(actions.find((a) => a.name === 'trait_list').inputSchema.required, ['entity_id']);
    assert.ok((await reader.client.listResources()).resources.some((r) => r.uri === uri));
    const resource = (await reader.client.readResource({ uri })).contents[0];
    assert.equal(resource.mimeType, 'application/json');
    assert.deepEqual(JSON.parse(resource.text), await mcp(reader, 'schema_list', {}));
    const create = async (is_secret = false) =>
      (await ui.invoke('entity_create', { ...op(), is_secret })).entity_id;
    const entity_id = await create(),
      project = await create(),
      hidden = await create(true);
    const context = 'entity:' + project;
    const android = 'client:android',
      web = 'client:web-canvas';
    for (const scope of ['global', context, android, web]) {
      const input = {
        ...op(),
        trait_name,
        entity_id,
        scope,
        data: scope,
        verified_at: '2026-01-01T00:00:00Z',
        stale_after: '2026-01-02T00:00:00Z',
      };
      assert.equal((await post(editor, 'trait_set', input)).status, 403);
      assert.equal((await post(reader, 'trait_set', input)).status, 403);
      const response = await post(writer, 'trait_set', input);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), await ui.invoke('trait_set', input));
    }
    await ui.invoke('schema_apply', { ...op(), trait_name: '#run-log', schema: {}, sync_policy: 'lazy' });
    await ui.invoke('trait_set', { ...op(), trait_name: '#run-log', entity_id, data: [1] });
    const lines = [];
    const request = { entity_id, scopes: [context, web] };
    assert.equal(
      await runCli(['invoke', 'trait_list', '--input', JSON.stringify(request)], {
        baseUrl: origin,
        token: reader.tokens.access_token,
        fetch,
        stdout: (line) => lines.push(line),
        stderr: () => {},
      }),
      0,
    );
    const list = await mcp(reader, 'trait_list', request);
    assert.deepEqual(JSON.parse(lines[0]), list);
    assert.deepEqual(
      list.traits.map((t) => t.data),
      ['global', context, web],
    );
    assert.equal(list.traits[0].freshness.status, 'stale');
    assert.deepEqual(list.lazy_omitted_traits, ['#run-log']);
    const batch = await mcp(reader, 'graph_batch_read', {
      entity_ids: [entity_id],
      scopes: [android],
      include_lazy: true,
    });
    assert.deepEqual(batch.entities[0].traits.find((t) => t.trait_name === '#run-log').data, [1]);
    assert.deepEqual(
      batch.entities[0].traits.filter((t) => t.trait_name === trait_name).map((t) => t.data),
      ['global', android],
    );
    await ui.invoke('edge_upsert', {
      ...op(),
      source_id: entity_id,
      target_id: project,
      relation_type: 'owns',
    });
    await ui.invoke('edge_upsert', { ...op(), source_id: hidden, target_id: project, relation_type: 'owns' });
    const reverse = { entity_id: project, direction: 'incoming' };
    assert.deepEqual(
      (await mcp(reader, 'edge_traverse', reverse)).edges.map((e) => e.source_id),
      [entity_id],
    );
    assert.equal((await mcp(trusted, 'edge_traverse', reverse)).edges.length, 2);
    await ui.invoke('trait_set', { ...op(), trait_name, entity_id: hidden, data: 'classified' });
    await ui.invoke('trait_set', { ...op(), trait_name, entity_id, data: 'classified', is_secret: true });
    assert.deepEqual((await mcp(reader, 'graph_search', { text_query: 'classified' })).matches, []);
    assert.equal((await mcp(trusted, 'graph_search', { text_query: 'classified' })).matches.length, 2);
    const restricted = await mcp(reader, 'graph_batch_read', {
      entity_ids: [entity_id, hidden, project],
      include_edges: true,
    });
    assert.deepEqual(restricted.missing_entity_ids, [hidden]);
    assert.ok(!JSON.stringify(restricted.entities).includes(hidden));
    assert.ok(!JSON.stringify(restricted.entities).includes('classified'));
    const update = { ...op(), trait_name, schema: { type: 'number' } };
    const omitted = await mcp(editor, 'schema_apply', update);
    assert.equal(omitted.incompatible_report_omitted, true);
    assert.equal(omitted.incompatible_truncated, false);
    assert.deepEqual(omitted.incompatible_traits, []);
    const changed = await mcp(reviewer, 'schema_apply', { ...update, ...op() });
    assert.equal(changed.incompatible_report_omitted, false);
    assert.equal(changed.incompatible_truncated, false);
    assert.equal(changed.incompatible_traits.length, 3);
    assert.ok(!JSON.stringify(changed).includes(hidden));
    await ui.invoke('trait_set', { ...op(), entity_id, trait_name, scope: web, data: 42 });
    await ui.invoke('trait_set', { ...op(), entity_id: hidden, trait_name, data: 42 });
    const rollback = await mcp(reviewer, 'schema_rollback', { ...op(), trait_name, target_version: 1 });
    assert.deepEqual(
      rollback.incompatible_traits.map((r) => r.entity_id),
      [entity_id],
    );
    const repair = await mcp(reader, 'trait_list', { entity_id, scopes: [web], include_global: false });
    assert.equal(repair.traits[0].data, 42);
    assert.equal(repair.traits[0].schema_status, 'needs_repair');
    assert.ok(repair.traits[0].validation_errors.length);
  },
);
