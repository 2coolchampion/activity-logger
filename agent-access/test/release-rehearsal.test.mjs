import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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

test('a release flag with no journal binding leaves agent access closed', { timeout: 60000 }, async (t) => {
  const worker = await createRehearsal(t, 'wrangler.jsonc');
  await worker.start({ RELEASE_SYNC_READS: 'true', RELEASE_SYNC_JOURNAL: releaseJournal });
  await assertUnavailable(worker);
  await assertSelectedCopiesRetired(worker);
});

test('local release routing retires selected copies and authorizes only the configured journal', { timeout: 120000 }, async (t) => {
  const worker = await createRehearsal(t, releaseConfig);
  await worker.start({}, 'test/fixtures/retired-oauth-worker.ts');
  const registration = await registerClient(worker.origin);
  const historical = await historicalTokens(worker, registration);
  assert.equal((await fetchMcp(worker, historical.access_token)).status, 200);

  await worker.start();
  await assertUnavailable(worker);
  await assertMcpRejected(worker, historical.access_token);
  await assertSelectedCopiesRetired(worker);

  await migrateBeforeProvenance(worker.dir);
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
  await t.test('a provisioned pre-0011 journal fails closed', async () => {
    await worker.start();
    await assertUnavailable(worker);
    await assertMcpRejected(worker, historical.access_token);
  });

  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  await worker.start({ SYNCED_QUERY_FIXTURE: 'true' });
  assert.deepEqual(await scopes(worker), [syncedScope, syncedWriteScope, 'offline_access']);
  await assertFixtureRoutesClosed(worker);
  await assertSelectedCopiesRetired(worker);
  await assertMcpRejected(worker, historical.access_token);
  const refresh = await fetch(worker.origin + '/oauth/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token',
      client_id: registration.clientId, refresh_token: historical.refresh_token, resource: worker.origin + '/mcp' }),
  });
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, 'invalid_grant');

  assert.equal((await fetch(worker.origin + '/mcp')).status, 401);
  const agent = await authorize(t, worker, registration, syncedScope);
  await assert.rejects(agent.call('list_shared_notes', bounds), /Tool list_shared_notes not found/);

  for (const vars of [
    { RELEASE_SYNC_READS: 'false' }, { RELEASE_SYNC_JOURNAL: ' ' }, { RELEASE_SYNC_JOURNAL: 'unprovisioned-journal' },
  ]) {
    await worker.start(vars);
    await assertUnavailable(worker);
    await assertMcpRejected(worker, agent.tokens.access_token);
  }
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    'ALTER TABLE synced_query_requests DROP COLUMN credential_expires_at_ms');
  await worker.start();
  await assertUnavailable(worker);
  await assertMcpRejected(worker, agent.tokens.access_token);
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    'ALTER TABLE synced_query_requests ADD COLUMN credential_expires_at_ms INTEGER');
  await worker.start();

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

  await worker.start({ RELEASE_SYNC_JOURNAL: 'another-rehearsal-journal' });
  await assert.rejects(agent.call('list_synced_notes', execution), { name: 'InsufficientScopeError' });
  assert.equal((await submitApproval(oldRequest.approval_url, { decision: 'review', code: worker.ownerCode })).status, 409);
  assert.equal((await submitApproval(oldRequest.approval_url, { decision: 'approve', proof: oldProof })).status, 409);
  await assertMcpRejected(worker, agent.tokens.access_token);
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

async function assertUnavailable(worker) {
  assert.deepEqual(await scopes(worker), []);
  assert.equal((await fetch(worker.origin + '/authorize')).status, 503);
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

async function historicalTokens(worker, { clientId, redirectUri }) {
  const verifier = randomBytes(32).toString('base64url');
  const resource = worker.origin + '/mcp';
  const url = new URL('/authorize', worker.origin);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, resource, response_type: 'code',
    scope: `${legacyScope} offline_access`, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const approved = await fetch(url, { redirect: 'manual' });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const response = await fetch(worker.origin + '/oauth/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
      code, code_verifier: verifier, resource,
    }),
  });
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.equal(tokens.scope, `${legacyScope} offline_access`);
  return tokens;
}

function fetchMcp(worker, token) {
  return fetch(worker.origin + '/mcp', { headers: { Authorization: `Bearer ${token}` } });
}

async function assertMcpRejected(worker, token) {
  const response = await fetchMcp(worker, token);
  assert.equal(response.status, 403);
  assert.match(response.headers.get('www-authenticate'), /insufficient_scope/);
}

async function assertSelectedCopiesRetired(worker) {
  for (const path of ['/v1/shared-notes', '/sharing/notes']) {
    for (const [suffix, method] of [['', 'GET'], ['', 'PUT'], ['/phone-copy', 'GET'], ['/phone-copy', 'DELETE']]) {
      const response = await fetch(worker.origin + path + suffix, {
        method, headers: { Authorization: `Bearer ${worker.ownerCode}` },
      });
      assert.equal(response.status, 404, `${method} ${path}${suffix}`);
    }
  }
}
