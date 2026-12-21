import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { executeAction, playbookActionModule } from '@activity-logger/core';
import { createLibraryProvider, recordConsent } from '../src/library-provider.ts';

// Run the real attachment and heartbeat code with an in-memory socket pair.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return {
      url: 'data:text/javascript,export class DurableObject { constructor(ctx) { this.ctx = ctx } }',
      shortCircuit: true,
    };
    if (context.parentURL?.startsWith(new URL('../src/', import.meta.url).href) && /^\.\/[a-z0-9-]+$/.test(specifier))
      return next(specifier + '.ts', context);
    return next(specifier, context);
  },
});
const { UiPresenceDurableObject } = await import('../src/ui-presence-do.ts');
const { graphActions } = await import('../src/library-actions.ts');
const { registerGraphTools } = await import('../src/v2-actions-mcp.ts');
hooks.deregister();

async function captureTool(t, env, auth, registry, id) {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'test', version: '1' });
  const store = {
    transaction: run => run(store),
    verifyConnectionPolicy: async caller => caller,
    captureProjection: async (_, ids) => ({
      rows: ids.filter(candidate => candidate === id).map(entity_id => ({ entity_id, revision: '1' })),
    }),
  };
  registerGraphTools(server, {}, auth, env, {
    registry,
    invoke: async (name, input) => ({ result: await executeAction(registry, name, input, auth, store) }),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  return () => client.callTool({ name: 'capture_canvas', arguments: {} });
}

test('a masked socket vetoes deployment and capture through blur, hibernation and focus changes', async t => {
  const tenantId = crypto.randomUUID();
  const auth = {
    actorId: tenantId, tenantId, connection: { id: crypto.randomUUID() },
    ownerHash: 'fixture', transport: 'mcp', excludedEntityIds: [], credentialEpoch: 1,
    scopes: ['graph:read', 'graph:write', 'graph:read-secret', 'ui:context'], revokedAtMs: null, expiresAtMs: null,
  };
  const sockets = [];
  const ctx = { getWebSockets: tag => sockets.filter(s => !tag || tag === s.identity.tab) };
  let presence = new UiPresenceDurableObject(ctx);
  const objects = new Set();
  const env = {
    LIBRARY_ENABLED: 'true', PLAYBOOKS_ENABLED: 'true',
    MEDIA: { head: async key => objects.has(key), put: async key => objects.add(key) },
    UI_PRESENCE: { idFromName: id => id, get: () => presence },
  };
  const provider = createLibraryProvider(env, auth);
  await recordConsent(env, auth, false, false, true);
  const applyAllowed = () => provider.canExecutePlaybooks(auth);
  const connect = () => {
    const identity = {
      tab: crypto.randomUUID(), connectionId: crypto.randomUUID(), credentialEpoch: 1, expiresAtMs: Date.now() + 60000,
    };
    let data = new TextEncoder().encode(JSON.stringify(identity)).buffer;
    const socket = {
      identity, readyState: WebSocket.OPEN, send() {},
      deserializeAttachment: () => data, serializeAttachment: value => { data = value; },
    };
    sockets.push(socket);
    return socket;
  };
  const first = connect();
  const second = connect();
  const id = crypto.randomUUID();
  const snapshot = {
    mode: 'focus', filtered: false, streamer_mode: false, scope: 'global', focus: [id],
    visible: [id], local_only: false, local: [], peek: null, selection: null,
  };
  const beat = (socket, value) => presence.webSocketMessage(socket, JSON.stringify({ snapshot: value }));
  beat(first, snapshot);
  assert.equal(await applyAllowed(), true);
  const preview = await graphActions(env, {}, auth, {});
  assert.ok(preview.registry.has('authorize_skill_deployment'));
  const capture = await captureTool(t, env, auth, preview.registry, id);
  const image = await capture();
  assert.equal(image.structuredContent?.mime_type, 'image/png');
  assert.ok(image.content[0].text === JSON.stringify(image.structuredContent));
  // Privacy can change while the execution marker is being read.
  const head = env.MEDIA.head;
  env.MEDIA.head = async key => {
    if (key.endsWith('/playbooks')) {
      beat(first, { ...snapshot, streamer_mode: true });
      beat(first, null);
    }
    return head(key);
  };
  assert.equal(await applyAllowed(), false);
  env.MEDIA.head = head;
  presence = new UiPresenceDurableObject(ctx);
  assert.equal(await presence.active(), null);
  await assert.rejects(preview.invoke('authorize_skill_deployment', {}), { code: 'not_found' });
  assert.equal(await applyAllowed(), false);
  beat(second, snapshot);
  assert.deepEqual((await presence.active()).snapshot.visible, [id]);
  const denied = await capture();
  assert.equal(denied.isError, true);
  assert.ok(!denied.structuredContent && !JSON.stringify(denied.content).includes('data_base64'));
  assert.equal(await presence.captureSession(), null);
  assert.equal(await applyAllowed(), false);
  beat(first, { ...snapshot, streamer_mode: true });
  beat(second, snapshot);
  const response = await presence.fetch(new Request('https://presence/heartbeat', {
    method: 'POST', headers: { 'X-Tab': JSON.stringify(first.identity) }, body: '{"snapshot":null}',
  }));
  assert.equal(response.status, 204);
  assert.equal(await applyAllowed(), false);
  assert.equal(await presence.captureSession(), null);
  beat(first, snapshot);
  beat(first, null);
  assert.equal(await applyAllowed(), true);
  beat(second, snapshot);
  assert.deepEqual((await presence.captureSession()).snapshot, snapshot);
  beat(first, { ...snapshot, streamer_mode: true });
  beat(second, snapshot);
  first.readyState = WebSocket.CLOSED;
  assert.equal(await applyAllowed(), true);
  assert.deepEqual((await presence.captureSession()).snapshot, snapshot);
});

test('HTTP and MCP registries require independent R2 execution consent for every Playbook action except read_skill', async () => {
  const tenantId = crypto.randomUUID();
  const auth = {
    actorId: tenantId, tenantId, connection: { id: crypto.randomUUID() },
    scopes: ['graph:read', 'graph:write', 'media:write', 'schema:write'], revokedAtMs: null, expiresAtMs: null,
  };
  const objects = new Set();
  const env = {
    LIBRARY_ENABLED: 'true', AI_ENRICHMENT_ENABLED: 'true', PLAYBOOKS_ENABLED: 'true',
    MEDIA: { head: async key => objects.has(key), put: async key => objects.add(key) },
  };
  const gated = playbookActionModule.actions.map(a => a.name).filter(name => name !== 'read_skill');
  const check = async authorized => {
    for (const sync of [false, true]) {
      const { registry } = await graphActions(env, {}, auth, {}, sync);
      assert.ok(registry.has('read_skill'));
      for (const name of [...gated, 'candy_generate', 'candy_propose'])
        assert.equal(registry.has(name), authorized, name);
    }
  };
  await recordConsent(env, auth, true, true);
  await check(false);
  await recordConsent(env, auth, false, false, true);
  await check(true);
  const granted = await graphActions(env, {}, auth, {});
  objects.delete(`consent/${tenantId}/${auth.connection.id}/playbooks`);
  await check(false);
  for (const name of gated) await assert.rejects(granted.invoke(name, {}), { code: 'not_found' });
});
