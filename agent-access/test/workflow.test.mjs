import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const wrangler = 'node_modules/wrangler/bin/wrangler.js';
const from = '2026-11-28T01:00:00+01:00';
const to = '2026-11-29T01:00:00+01:00';

test('OAuth sign-in, date-filtered note reads, and revocation', { timeout: 60000 }, async (t) => {
  const { origin, ownerCode } = await startWorker(t);
  const resource = `${origin}/mcp`;
  const challenge = await fetch(resource);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /notes:read/);
  const crossOrigin = await fetch(resource, { headers: { Origin: 'https://other.example' } });
  assert.equal(crossOrigin.status, 403);
  const metadata = await json(await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`));
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  const issuer = await json(await fetch(`${origin}/.well-known/oauth-authorization-server`));
  assert.equal(issuer.client_id_metadata_document_supported, true);
  const redirectUri = 'http://127.0.0.1:49152/callback';
  if (!process.env.WORKFLOW_ORIGIN) {
    assert.ok(issuer.registration_endpoint);
    assert.deepEqual(issuer.scopes_supported, ['notes:read', 'offline_access']);
    for (const path of ['/v1/fixture', '/owner/synced-query/10000000-0000-4000-8000-000000000022']) {
      assert.equal((await fetch(origin + path)).status, 404);
    }
  }
  let clientId = 'https://opencode.ai/oauth/opencode/client.json';
  if (issuer.registration_endpoint) {
    const registration = await json(await fetch(issuer.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Activity Logger workflow test', redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
    }));
    clientId = registration.client_id;
  }
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(issuer.authorization_endpoint);
  authorize.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, resource, response_type: 'code',
    scope: 'notes:read offline_access', state: 'test-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const page = await fetch(authorize);
  const body = await page.text();
  assert.equal(page.status, 200, body);
  assert.equal(page.headers.get('content-security-policy'),
    `default-src 'none'; form-action 'self' ${new URL(redirectUri).origin}; frame-ancestors 'none'`);
  const cookie = page.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ');
  const handle = body.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(cookie && handle);

  const approve = (code, cookieValue) => fetch(issuer.authorization_endpoint, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookieValue, Origin: origin, Accept: 'application/json' },
    body: new URLSearchParams({ handle, code, decision: 'approve' }),
  });
  assert.equal((await approve('0'.repeat(64), cookie)).status, 403);
  assert.equal((await approve(ownerCode, '')).status, 400);
  const approval = await approve(ownerCode, cookie);
  assert.equal(approval.status, 302, (await approval.text()).slice(0, 400));
  assert.equal((await approve(ownerCode, cookie)).status, 400);
  const callback = new URL(approval.headers.get('location'));
  assert.equal(callback.searchParams.get('state'), 'test-state');
  assert.equal(callback.searchParams.get('iss'), origin);
  const tokenRequest = new URLSearchParams({
    grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
    code: callback.searchParams.get('code'), code_verifier: verifier, resource,
  });
  const wrongAudience = new URLSearchParams(tokenRequest);
  wrongAudience.set('resource', `${origin}/other`);
  assert.equal((await fetch(issuer.token_endpoint, { method: 'POST', body: wrongAudience })).status, 400);
  const tokens = await json(await fetch(issuer.token_endpoint, { method: 'POST', body: tokenRequest }));
  assert.ok(tokens.access_token && tokens.refresh_token);

  for (const mode of [{ pin: '2026-07-28' }, 'legacy']) {
    const client = new Client({ name: 'workflow-test', version: '1' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    }));
    try {
      await checkNotes(client);
      if (mode !== 'legacy') await checkOwnerSharing(client, origin, ownerCode, tokens.access_token);
    } finally {
      await client.close();
    }
  }

  const refreshed = await json(await fetch(issuer.token_endpoint, {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, resource,
    }),
  }));
  assert.ok(refreshed.access_token && refreshed.refresh_token);
  const revoke = await fetch(issuer.revocation_endpoint, {
    method: 'POST', body: new URLSearchParams({ token: refreshed.refresh_token, client_id: clientId }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${refreshed.access_token}` } })).status, 401);
});

async function checkOwnerSharing(client, origin, ownerCode, readToken) {
  const endpoint = `${origin}/sharing/notes`;
  const start = `phone-workflow-${randomBytes(8).toString('hex')}`;
  const id = `${start}-test`;
  const otherId = `${start}-other`;
  const note = {
    id, created_at_ms: Date.parse('2001-02-03T08:11:12Z'), capture_zone: 'Europe/Zagreb',
    edited_at_ms: null, legacy_saved_at_ms: Date.parse('2001-02-03T09:00:00Z'), body: 'Fictional feedback 🙂',
  };
  const ownerRequest = (url, init) => fetch(url, { ...init, headers: { ...init?.headers, Authorization: `Bearer ${ownerCode}` } });
  const upload = (authorization, notes) => fetch(endpoint, { method: 'PUT', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${authorization}`,
  }, body: JSON.stringify({ notes }) });
  const get = (note_id) => client.callTool({ name: 'get_shared_note', arguments: { note_id } });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await upload(readToken, [note])).status, 401);
  assert.equal((await ownerRequest(`${endpoint}/sample-b`, { method: 'DELETE' })).status, 404);
  try {
    assert.equal((await upload(ownerCode, [note, { ...note, id: otherId, body: '' }])).status, 400);
    assert.equal((await get(id)).isError, true);
    assert.equal((await upload(ownerCode, [note, { ...note, id: otherId }])).status, 204);
    assert.equal((await upload(ownerCode, [note])).status, 204);
    const shared = await json(await ownerRequest(`${endpoint}?after=${start}`));
    assert.deepEqual(shared.notes.filter((item) => item.id.startsWith(start)).map((item) => item.id), [otherId, id]);
    const listed = await client.callTool({ name: 'list_shared_notes', arguments: {
      from: '2001-02-03T00:00:00Z', to: '2001-02-04T00:00:00Z',
    } });
    assert.ok(listed.structuredContent.notes.some((item) => item.id === id));
    const original = (await get(id)).structuredContent.note;
    assert.equal(original.text, note.body);
    assert.equal(original.edited_at, null);
    assert.equal(original.legacy_saved_at, '2001-02-03T09:00:00.000Z');
    const update = { ...note, body: 'Edited fictional feedback', edited_at_ms: note.legacy_saved_at_ms, legacy_saved_at_ms: null };
    assert.equal((await upload(ownerCode, [update])).status, 204);
    const updated = (await get(id)).structuredContent.note;
    assert.equal(updated.text, update.body);
    assert.equal(updated.edited_at, '2001-02-03T09:00:00.000Z');
    assert.equal(updated.legacy_saved_at, null);
  } finally {
    for (const noteId of [id, otherId]) {
      assert.equal((await ownerRequest(`${endpoint}/${noteId}`, { method: 'DELETE' })).status, 204);
    }
  }
  assert.equal((await get(id)).isError, true);
}

async function checkNotes(client) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['get_shared_note', 'list_shared_notes']);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  const list = (args) => client.callTool({ name: 'list_shared_notes', arguments: { from, to, ...args } });
  const page = (await list({ limit: 1 })).structuredContent;
  assert.deepEqual(page.notes.map((note) => note.id), ['sample-b']);
  const next = (await list({ cursor: page.next_cursor })).structuredContent;
  assert.deepEqual(next.notes.map((note) => note.id), ['sample-a', 'sample-start']);
  const edited = (await list({ time_field: 'edited_at' })).structuredContent;
  assert.deepEqual(edited.notes.map((note) => note.id), ['sample-b', 'sample-a', 'sample-start']);
  assert.equal((await list({ to: from })).isError, true);
  assert.equal((await list({ cursor: page.next_cursor, time_field: 'edited_at' })).isError, true);
  const get = (note_id, offset) => client.callTool({ name: 'get_shared_note', arguments: { note_id, offset } });
  const note = (await get('sample-b')).structuredContent.note;
  assert.match(note.text, /select several notes.*🙂/u);
  assert.equal(note.capture_zone, 'Europe/Zagreb');
  const legacy = (await get('sample-legacy')).structuredContent.note;
  assert.equal(legacy.edited_at, null);
  assert.equal(legacy.legacy_saved_at, '2026-11-28T08:00:00.000Z');
  const firstChunk = (await get('sample-long')).structuredContent;
  assert.equal(firstChunk.note.text, '🙂'.repeat(4000));
  assert.equal(firstChunk.next_offset, 4000);
  const finalChunk = (await get('sample-long', firstChunk.next_offset)).structuredContent;
  assert.equal(finalChunk.note.text, 'End of a long sample note.');
  assert.equal(finalChunk.next_offset, null);
  assert.equal((await get('unshared')).isError, true);
}

async function json(response) {
  const body = await response.text();
  assert.ok(response.ok, `HTTP ${response.status}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function startWorker(t) {
  if (process.env.WORKFLOW_ORIGIN && process.env.WORKFLOW_OWNER_CODE) {
    return { origin: process.env.WORKFLOW_ORIGIN, ownerCode: process.env.WORKFLOW_OWNER_CODE };
  }
  if (process.env.WORKFLOW_ORIGIN || process.env.WORKFLOW_OWNER_CODE) {
    throw new Error('Set both WORKFLOW_ORIGIN and WORKFLOW_OWNER_CODE for a remote workflow test.');
  }

  const dir = await mkdtemp(join(tmpdir(), 'activity-logger-mcp-'));
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  const ownerCode = randomBytes(32).toString('hex');
  const envFile = join(dir, '.dev.vars');
  await writeFile(envFile, `OWNER_ACCESS_CODE=${ownerCode}\n`, { mode: 0o600 });
  const run = (...args) => execFileSync(process.execPath, [wrangler, ...args], { encoding: 'utf8' });
  run('d1', 'migrations', 'apply', 'NOTES', '--local', '--persist-to', dir);
  run('d1', 'execute', 'NOTES', '--local', '--persist-to', dir, '--file', 'fixtures/sample-notes.sql');
  child = spawn(process.execPath, [wrangler, 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port),
    '--persist-to', dir, '--env-file', envFile, '--var', `PUBLIC_ORIGIN:${origin}`, '--var', 'ENABLE_DCR:true'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => {
    output = (output + data).slice(-6000);
  });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5_000) }).then((response) => response.ok, () => false)) {
      return { origin, ownerCode };
    }
    await delay(100);
  }
  throw new Error(`Local Worker did not start. ${output}`);
}
