import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeAction } from '@activity-logger/core';
import { decode } from 'fast-png';
import { canvasCapture } from '../src/canvas-capture.ts';
import { createLibraryProvider, recordConsent } from '../src/library-provider.ts';

const tenantId = crypto.randomUUID();
const auth = {
  tenantId, actorId: tenantId, ownerHash: 'fixture', credentialEpoch: 1, transport: 'mcp',
  scopes: ['graph:read', 'graph:read-secret', 'ui:context', 'graph:write'],
  connection: { id: crypto.randomUUID() }, excludedEntityIds: [], expiresAtMs: null, revokedAtMs: null,
};
const primary = crypto.randomUUID();
const secret = crypto.randomUUID();
const excluded = crypto.randomUUID();
const ownerExcluded = crypto.randomUUID();
const secondary = crypto.randomUUID();

function fixture() {
  const session = {
    connectionId: crypto.randomUUID(), credentialEpoch: 1, expiresAtMs: Date.now() + 60000,
    at: Date.now(), version: crypto.randomUUID(),
    snapshot: {
      local: [], mode: 'focus', scope: 'global', filtered: false, streamer_mode: false,
      focus: [primary, secret], visible: [primary, secret, excluded, ownerExcluded, secondary],
      peek: 'local:overlay', selection: { id: 'local:overlay', parts: [{ text: '<svg onload="bad"/>', is_secret: false }] },
    },
  };
  const state = { session, enabled: true, revision: 1, revoked: false };
  const store = {
    transaction: async run => run(store),
    verifyConnectionPolicy: async caller => {
      if (state.revoked) throw Error('revoked');
      return { ...caller, excludedEntityIds: [caller.connection.id === session.connectionId ? ownerExcluded : excluded] };
    },
    captureProjection: async (caller, ids) => {
      assert.equal(caller.tenantId, tenantId);
      assert.ok(!caller.scopes.includes('graph:read-secret'));
      assert.deepEqual(caller.excludedEntityIds, [excluded, ownerExcluded]);
      return { rows: ids.filter(id => [primary, secondary].includes(id)).map(entity_id => ({
        entity_id, revision: state.revision,
      })) };
    },
  };
  const action = canvasCapture({ active: async () => state.session, enabled: async () => state.enabled });
  const registry = new Map([[action.name, action]]);
  state.call = (change, input = {}, caller = auth) => {
    let transactions = 0;
    store.transaction = async run => {
      if (++transactions === 2) change?.(state);
      return run(store);
    };
    return executeAction(registry, action.name, input, caller, store);
  };
  return state;
}

test('capture renders only authorized layout landmarks in a bounded metadata-free PNG', async () => {
  const { call, session } = fixture();
  const image = await call();
  const bytes = Buffer.from(image.data_base64, 'base64');
  const chunks = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12)
    chunks.push(bytes.toString('ascii', at + 4, at + 8));
  assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND']);
  const { width, height, data, channels } = decode(bytes);
  assert.deepEqual([width, height, channels], [640, 360, 3]);
  const pixel = (x, y) => Buffer.from(data).readUIntBE((y * width + x) * channels, 3);
  assert.equal(pixel(320, 12), 0x47cbb2);
  assert.equal(pixel(320, 160), 0xf5f7fb);
  assert.equal(pixel(20, 25), 0x83a6d1);
  assert.equal(pixel(620, 25), 0x102033);
  Object.assign(session.snapshot, { focus: [primary], visible: [primary, secondary], peek: null, selection: null });
  assert.ok((await call()).data_base64 === image.data_base64);
  Object.assign(session.snapshot, { local_only: true, focus: ['local:a'], visible: ['local:a','local:b','local:c'],
    local: ['local:a','local:b','local:c'].map(id => ({ id, is_secret: id === 'local:b' })) });
  assert.ok((await call()).data_base64 === image.data_base64);
  session.snapshot.visible.push(primary);
  await assert.rejects(call(), { code: 'not_found' });
});

test('strict capture refuses absent, conflicting or stale presence and unauthorized requests', async () => {
  for (const change of [
    f => { f.session = null; },
    f => { f.session.at -= 30000; },
    f => { f.session.expiresAtMs = 0; },
    f => { f.session.credentialEpoch++; },
    f => { f.session.snapshot.streamer_mode = true; },
    f => { delete f.session.snapshot.streamer_mode; },
    f => { f.session.snapshot.focus = [crypto.randomUUID()]; },
    f => { f.session.snapshot.scope = 'entity:' + secret; },
    f => { f.session.snapshot.visible.push(primary); },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.call(), { code: 'not_found' });
  }
  const { call } = fixture();
  for (const input of [{ frame: '<svg/>' }, { tenant_id: crypto.randomUUID() }, { streamer_mode: false }])
    await assert.rejects(call(null, input), { code: 'invalid_input' });
  for (const scopes of [['graph:read'], ['ui:context']])
    await assert.rejects(call(null, {}, { ...auth, scopes }), { code: 'forbidden' });
});

test('no output survives changes between rendering and delivery even with secret access', async () => {
  for (const change of [
    f => { f.session.snapshot.streamer_mode = true; },
    f => { f.session.version = crypto.randomUUID(); },
    f => { f.session.connectionId = crypto.randomUUID(); },
    f => { f.session.snapshot.visible.pop(); },
    f => { f.revision++; },
    f => { f.enabled = false; },
    f => { f.revoked = true; },
  ]) await assert.rejects(fixture().call(change), /Not found|revoked/);
});

test('Playbook access requires live control state and independent, connection-bound Playbook consent', async () => {
  const objects = new Set();
  const MEDIA = { head: async key => objects.has(key) || null, put: async key => objects.add(key) };
  const env = { MEDIA, LIBRARY_ENABLED: 'true', AI_ENRICHMENT_ENABLED: 'true' };
  const p = createLibraryProvider(env, auth);
  await recordConsent(env, auth, true, true, true);
  assert.equal(await p.playbooksEnabled(auth), false);
  env.PLAYBOOKS_ENABLED = 'true';
  assert.equal(await p.playbooksEnabled(auth), true);
  assert.equal(await p.canExecutePlaybooks(auth), false);
  await recordConsent(env, auth, false, false, true);
  assert.equal(await p.canExecutePlaybooks(auth), true);
  for (const change of [
    { actorId: crypto.randomUUID() }, { connection: { id: crypto.randomUUID() } },
    { expiresAtMs: 0 }, { revokedAtMs: Date.now() }, { scopes: ['graph:read'] },
  ]) assert.equal(await p.canExecutePlaybooks({ ...auth, ...change }), false);
  for (const key of ['control/disabled', 'control/phase3-disabled']) {
    objects.add(key);
    assert.equal(await p.playbooksEnabled(auth), false);
    assert.equal(await p.canExecutePlaybooks(auth), false);
    objects.delete(key);
  }
  objects.delete('consent/' + tenantId + '/' + auth.connection.id + '/playbooks');
  assert.equal(await p.canExecutePlaybooks(auth), false);
  assert.equal(await p.admin(auth), true);
  env.LIBRARY_ENABLED = 'false';
  assert.equal(await p.playbooksEnabled(auth), false);
  env.LIBRARY_ENABLED = 'true';
  MEDIA.head = async () => { throw Error('unavailable'); };
  assert.equal(await p.playbooksEnabled(auth), false);
});
