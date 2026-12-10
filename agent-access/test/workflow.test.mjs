import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { onlyText, submitApproval } from './query-worker.mjs';
import { createRehearsal } from './release-rehearsal-worker.mjs';

const readScope = 'notes:synced-query';
const from = '2026-11-28T01:00:00+01:00';
const to = '2026-11-29T01:00:00+01:00';

test('OAuth sign-in, date-filtered note reads, and revocation', { timeout: 60000 }, async (t) => {
  const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
  await worker.start();
  const { origin, ownerCode } = worker;
  const resource = `${origin}/mcp`;
  const challenge = await fetch(resource);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /notes:synced-query/);
  const crossOrigin = await fetch(resource, { headers: { Origin: 'https://other.example' } });
  assert.equal(crossOrigin.status, 403);
  const metadata = await json(await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`));
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  const issuer = await json(await fetch(`${origin}/.well-known/oauth-authorization-server`));
  assert.equal(issuer.client_id_metadata_document_supported, true);
  const redirectUri = 'http://127.0.0.1:49152/callback';
  assert.equal(issuer.registration_endpoint, `${origin}/oauth/register`);
  assert.deepEqual(issuer.scopes_supported, [readScope, 'notes:synced-write', 'offline_access']);
  for (const path of ['/v1/fixture', '/v1/staging-fixture']) {
    assert.equal((await fetch(origin + path)).status, 404);
  }
  const { client_id: clientId } = await json(await fetch(issuer.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Activity Logger workflow test', redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
  }));
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(issuer.authorization_endpoint);
  authorize.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, resource, response_type: 'code',
    scope: `${readScope} offline_access`, state: 'test-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  for (const scope of ['notes:read', `notes:read ${readScope} offline_access`]) {
    const retired = new URL(authorize);
    retired.searchParams.set('scope', scope);
    const response = await fetch(retired, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const callback = new URL(response.headers.get('location'));
    assert.equal(callback.searchParams.get('error'), 'invalid_scope');
    assert.equal(callback.searchParams.get('code'), null);
  }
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
  const wrongVerifier = new URLSearchParams(tokenRequest);
  wrongVerifier.set('code_verifier', randomBytes(32).toString('base64url'));
  assert.equal((await fetch(issuer.token_endpoint, { method: 'POST', body: wrongVerifier })).status, 400);
  const tokens = await json(await fetch(issuer.token_endpoint, { method: 'POST', body: tokenRequest }));
  assert.ok(tokens.access_token && tokens.refresh_token);

  for (const mode of [{ pin: '2026-07-28' }, 'legacy']) {
    const client = new Client({ name: 'workflow-test', version: '1' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    }));
    try {
      await checkNotes(client, ownerCode);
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

async function checkNotes(client, ownerCode) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
  assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === 'object'));
  const call = async (name, args) => onlyText(await client.callTool({ name, arguments: args }));
  const request = await call('request_synced_notes', { from, to, time_zone: 'Europe/Zagreb' });
  assert.equal(request.status, 'pending');

  const { execution_id } = request;
  const list = (args) => call('list_synced_notes', { execution_id, ...args });
  assert.deepEqual(await list({}), { status: 'pending' });
  const review = await submitApproval(request.approval_url, { decision: 'review', code: ownerCode });
  assert.equal(review.status, 200);
  const proof = (await review.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
  assert.ok(proof);
  assert.equal((await submitApproval(request.approval_url, { decision: 'approve', proof })).status, 200);

  const page = await list({ limit: 1 });
  assert.deepEqual(page.notes.map(({ preview }) => preview), ['Saved the release rehearsal bike ride.']);
  assert.ok(page.next_cursor);
  const next = await list({ cursor: page.next_cursor });
  assert.deepEqual(next.notes.map(({ preview }) => preview), ['Saved the release rehearsal lunch.']);
  assert.equal(next.next_cursor, null);
  const ref = page.notes[0].ref;
  const details = await call('get_synced_notes', { execution_id, refs: [ref] });
  assert.deepEqual(details.notes, [{ ref, text: 'Saved the release rehearsal bike ride.' }]);
}

async function json(response) {
  const body = await response.text();
  assert.ok(response.ok, `HTTP ${response.status}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}
