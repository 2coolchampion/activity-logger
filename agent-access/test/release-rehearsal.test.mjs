import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

const legacyScope = 'notes:read';
const syncedScope = 'notes:synced-query';
const syncedWriteScope = 'notes:synced-write';
const bounds = { from: '2026-11-28T00:00:00Z', to: '2026-11-29T00:00:00Z' };
const query = { ...bounds, time_zone: 'UTC' };
const exampleApproval = '/owner/synced-query/10000000-0000-4000-8000-000000000022';
const releaseJournal = 'release-rehearsal-journal';
const releaseConfig = 'wrangler.release-rehearsal.jsonc';

test('a release flag with no journal binding leaves the selected-copy service available', { timeout: 60000 }, async (t) => {
  const worker = await createRehearsal(t, 'wrangler.jsonc');
  await worker.start({ RELEASE_SYNC_READS: 'true', RELEASE_SYNC_JOURNAL: releaseJournal });
  await assertLegacyDiscovery(worker);
  const registration = await registerClient(worker.origin);
  const client = await authorize(t, worker, registration, legacyScope);
  await assertLegacyNotes(client);
  await assertFixtureRoutesClosed(worker);
});

test('local release routing preserves existing copies and authorizes only the configured active journal', { timeout: 120000 }, async (t) => {
  const worker = await createRehearsal(t, releaseConfig);
  await worker.start();
  await assertLegacyDiscovery(worker);
  const registration = await registerClient(worker.origin);
  const legacy = await authorize(t, worker, registration, legacyScope);
  await assertLegacyNotes(legacy);

  await migrateBeforeProvenance(worker.dir);
  await worker.start();
  await assertLegacyDiscovery(worker);
  await assertLegacyNotes(legacy);

  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
  await t.test('a provisioned pre-0011 journal still serves only selected-copy tools', async () => {
    await worker.start();
    await assertLegacyDiscovery(worker);
    const { tools } = await legacy.client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ['get_shared_note', 'list_shared_notes']);
    await assertLegacyNotes(legacy);
  });
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  for (const vars of [
    { RELEASE_SYNC_READS: 'false' }, { RELEASE_SYNC_JOURNAL: ' ' }, { RELEASE_SYNC_JOURNAL: 'unprovisioned-journal' },
  ]) {
    await worker.start(vars);
    await assertLegacyDiscovery(worker);
    await assertLegacyNotes(legacy);
  }
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    'ALTER TABLE synced_query_requests DROP COLUMN credential_expires_at_ms');
  await worker.start();
  await assertLegacyDiscovery(worker);
  await assertLegacyNotes(legacy);
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    'ALTER TABLE synced_query_requests ADD COLUMN credential_expires_at_ms INTEGER');

  await worker.start({ SYNCED_QUERY_FIXTURE: 'true' });
  const discovery = await scopes(worker);
  assert.deepEqual(discovery, [legacyScope, syncedScope, syncedWriteScope, 'offline_access']);
  await assertFixtureRoutesClosed(worker);
  await assertLegacyNotes(legacy);
  await assert.rejects(legacy.call('request_synced_notes', query), /Tool request_synced_notes not found/);
  assert.equal((await fetch(worker.origin + '/mcp')).status, 401);
  const agent = await authorize(t, worker, registration, syncedScope);
  await assert.rejects(agent.call('list_shared_notes', bounds), /Tool list_shared_notes not found/);

  await t.test('synced read tools require an explicit read scope', async () => {
    const writer = await authorize(t, worker, registration, syncedWriteScope);
    const toolNames = async ({ client }) => (await client.listTools()).tools.map(({ name }) => name).sort();
    assert.deepEqual(await toolNames(writer), ['create_synced_note', 'edit_synced_note']);
    await assert.rejects(writer.call('request_synced_notes', query), /Tool request_synced_notes not found/);
    assert.deepEqual(await toolNames(agent), ['get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
  });

  const request = onlyText(await agent.call('request_synced_notes', query));
  assert.equal(request.status, 'pending');
  const execution = { execution_id: request.execution_id };
  assert.deepEqual(onlyText(await agent.call('list_synced_notes', execution)), { status: 'pending' });
  assert.doesNotMatch(await (await fetch(request.approval_url)).text(), /release rehearsal (bike|lunch)/);
  const review = await submitApproval(request.approval_url, { decision: 'review', code: worker.ownerCode });
  assert.equal(review.status, 200);
  const html = await review.text();
  assert.match(html, /Active synced text/);
  assert.match(html, /Approve once/);
  const proof = html.match(/name="proof" value="([a-f0-9]+)"/)?.[1];
  assert.ok(proof);
  assert.equal((await submitApproval(request.approval_url, { decision: 'approve', proof })).status, 200);
  assert.equal((await submitApproval(request.approval_url, { decision: 'approve', proof })).status, 409);
  const page = onlyText(await agent.call('list_synced_notes', { ...execution, limit: 1 }));
  assert.deepEqual(page.notes.map(({ preview }) => preview), ['Saved the release rehearsal bike ride.']);
  assert.ok(page.next_cursor);
  const next = onlyText(await agent.call('list_synced_notes', { ...execution, cursor: page.next_cursor }));
  assert.deepEqual(next.notes.map(({ preview }) => preview), ['Saved the release rehearsal lunch.']);
  assert.equal(next.next_cursor, null);
  const details = onlyText(await agent.call('get_synced_notes', { ...execution, refs: [page.notes[0].ref] }));
  assert.deepEqual(details.notes.map(({ text }) => text), ['Saved the release rehearsal bike ride.']);
  const oldRequest = onlyText(await agent.call('request_synced_notes', query));
  const oldReview = await submitApproval(oldRequest.approval_url, { decision: 'review', code: worker.ownerCode });
  assert.equal(oldReview.status, 200);
  const oldProof = (await oldReview.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
  assert.ok(oldProof);

  await worker.start({ RELEASE_SYNC_JOURNAL: 'release-rehearsal-staged' });
  const stagedAgent = await authorize(t, worker, registration, syncedScope);
  const staged = onlyText(await stagedAgent.call('request_synced_notes', query));
  assert.equal(staged.status, 'pending');
  const unavailable = await submitApproval(staged.approval_url, { decision: 'review', code: worker.ownerCode });
  assert.equal(unavailable.status, 409);
  assert.doesNotMatch(await unavailable.text(), /Private text/);
  const withheld = await stagedAgent.call('list_synced_notes', { execution_id: staged.execution_id });
  assert.equal(withheld.isError, true);
  assert.doesNotMatch(JSON.stringify(withheld.content), /Private text|count/);
  await assertLegacyNotes(legacy);

  await worker.start({ RELEASE_SYNC_JOURNAL: 'another-rehearsal-journal' });
  await assert.rejects(agent.call('list_synced_notes', execution), { name: 'InsufficientScopeError' });
  assert.equal((await submitApproval(oldRequest.approval_url, { decision: 'review', code: worker.ownerCode })).status, 409);
  assert.equal((await submitApproval(oldRequest.approval_url, { decision: 'approve', proof: oldProof })).status, 409);
  await assertLegacyNotes(legacy);
  const selectedCopy = {
    id: 'phone-rehearsal-copy', body: 'Selected copy remains separate.',
    capture_zone: 'UTC', created_at_ms: Date.parse(bounds.from), edited_at_ms: null, legacy_saved_at_ms: null,
  };
  const ownerHeaders = { Authorization: `Bearer ${worker.ownerCode}` };
  const sharingUrl = worker.origin + '/sharing/notes';
  assert.equal((await fetch(sharingUrl, {
    method: 'PUT', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: [selectedCopy] }),
  })).status, 204);
  assert.equal((await fetch(`${sharingUrl}/${selectedCopy.id}`, { method: 'DELETE', headers: ownerHeaders })).status, 204);
  await assertLegacyNotes(legacy);
});

async function migrateBeforeProvenance(dir) {
  const migrations = 'fixture-migrations';
  await mkdir(join(dir, migrations));
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0011_') await copyFile(join(migrations, file), join(dir, migrations, file));
  }
  const config = JSON.parse(await readFile(releaseConfig, 'utf8'));
  const configPath = join(dir, 'wrangler.pre-0011.json');
  await writeFile(configPath, JSON.stringify({ ...config, main: resolve(config.main) }));
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations', 'apply', 'RELEASE_SYNC',
    '--config', configPath, '--local', '--persist-to', dir], { stdio: 'pipe' });
}

async function scopes(worker) {
  const response = await fetch(worker.origin + '/.well-known/oauth-authorization-server');
  assert.equal(response.status, 200);
  return (await response.json()).scopes_supported;
}

async function assertLegacyDiscovery(worker) {
  assert.deepEqual(await scopes(worker), [legacyScope, 'offline_access']);
  for (const path of ['/owner/synced-read-grants', exampleApproval]) {
    assert.equal((await fetch(worker.origin + path)).status, 404);
  }
  await assertFixtureRoutesClosed(worker);
}

async function assertFixtureRoutesClosed(worker) {
  for (const path of ['/v1/fixture', '/v1/fixture/snapshot', '/v1/staging-fixture']) {
    const response = await fetch(worker.origin + path, { headers: { Authorization: `Bearer ${worker.fixtureKey}` } });
    assert.equal(response.status, 404);
  }
}

async function assertLegacyNotes(client) {
  const result = await client.call('list_shared_notes', bounds);
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent.notes.map(({ id }) => id), ['sample-b', 'sample-a', 'sample-start']);
}
