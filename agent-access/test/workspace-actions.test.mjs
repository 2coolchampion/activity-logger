import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultKeymapConfig, defaultVerifierSpecs, workspaceSchemas } from '@activity-logger/core/workspace';
import { startGraph } from './graph-worker.mjs';
import { authorize, onlyText, registerClient } from './query-worker.mjs';

const names = ['workspace_choices', 'workspace_list', 'workspace_validate'];
const op = () => ({ operation_id: crypto.randomUUID() });

test('restricted workspace HTTP and MCP share discovery, validation, errors and revocation', { timeout: 120000 }, async t => {
  const { worker } = await startGraph(t, { library: true });
  const registration = await registerClient(worker.origin);
  const grant = scopes => authorize(t, worker, registration, scopes);
  const reader = await grant('graph:read');
  const editor = await grant('graph:read graph:write schema:write');
  const headers = agent => ({ Authorization: 'Bearer ' + agent.tokens.access_token, 'Content-Type': 'application/json' });
  const post = (agent, name, input) => fetch(worker.origin + '/v2/actions/' + name, {
    method: 'POST', headers: headers(agent), body: JSON.stringify(input),
  });
  const parity = async (name, input) => {
    const response = await post(reader, name, input);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(onlyText(await reader.call(name, input)), result);
    return result;
  };
  async function discovery(agent) {
    const { actions } = await (await fetch(worker.origin + '/v2/actions', { headers: headers(agent) })).json();
    const { tools } = await agent.client.listTools();
    const http = actions.map(a => a.name);
    assert.deepEqual(tools.map(tool => tool.name), http);
    return http;
  }
  assert.deepEqual((await discovery(reader)).filter(name => name.startsWith('workspace_')), names);
  const write = async (name, input = {}) => onlyText(await editor.call(name, { ...op(), ...input }));
  const keymap = '#keymap-config';
  for (const [trait_name, schema] of Object.entries({
    '#verifier-spec': workspaceSchemas['#verifier-spec'], [keymap]: workspaceSchemas[keymap], '#secret': {},
  })) await write('schema_apply', { trait_name, schema, base_version: 0 });
  const verifier = (await write('entity_create')).entity_id;
  await write('trait_set', { entity_id: verifier, trait_name: '#verifier-spec', data: defaultVerifierSpecs[keymap] });
  const { entity_id } = await write('entity_create');
  await write('edge_upsert', { source_id: entity_id, target_id: verifier, relation_type: 'verified_by', props: { contract: 1 } });
  const document = { entity_id, trait_name: keymap, data: defaultKeymapConfig };
  await write('trait_set', document);
  const choice = (await write('entity_create')).entity_id;
  assert.equal((await parity('workspace_list', { kind: keymap, limit: 1 })).records[0].verifier_id, verifier);
  assert.deepEqual(await parity('workspace_validate', document), { valid: true, diagnostics: [] });
  assert.deepEqual((await parity('workspace_choices', { query: '', limit: 25 })).records.map(r => r.entity_id), [choice]);

  const invalid = {
    ...document,
    data: { ...document.data, bindings: [{ id: 'test', action: 'private.action', keys: ['Alt+J'], when: '' }] },
  };
  const diagnostics = await parity('workspace_validate', invalid);
  assert.equal(diagnostics.diagnostics[0].code, 'UNKNOWN_ACTION');
  const input = { ...op(), ...invalid, base_revision: 1 };
  const response = await post(editor, 'trait_set', input);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.deepEqual(body, { error: 'invalid_workspace', message: 'UNKNOWN_ACTION at bindings[0].action' });
  const error = await editor.call('trait_set', input);
  assert.equal(error.isError, true);
  assert.equal(error.content[0].text, body.message);

  await write('trait_set', { entity_id: verifier, trait_name: '#secret', data: {} });
  assert.deepEqual((await parity('workspace_list', { kind: keymap })).records, []);
  assert.deepEqual(await parity('workspace_validate', document),
    await parity('workspace_validate', { ...document, entity_id: crypto.randomUUID() }));
  assert.deepEqual((await parity('graph_search', { trait_name: keymap })).matches, []);
  await worker.start({ LIBRARY_ENABLED: 'false' });
  const legacy = await grant('graph:read');
  const legacyNames = await discovery(legacy);
  assert.ok(legacyNames.includes('trait_list'));
  assert.ok(!legacyNames.includes('source_list') && names.every(name => !legacyNames.includes(name)));
  assert.equal((await post(legacy, 'workspace_list', { kind: keymap })).status, 404);
});
