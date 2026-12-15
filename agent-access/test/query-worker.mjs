import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export async function startQueryWorker(t, { previousSeed, clock = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'activity-logger-query-'));
  const config = ['--config', 'wrangler.query-fixture.jsonc', '--local', '--persist-to', dir];
  const ownerCode = randomBytes(32).toString('hex');
  const fixtureKey = randomBytes(32).toString('hex');
  const otherKey = randomBytes(32).toString('hex');
  const envFile = join(dir, '.dev.vars');
  await writeFile(envFile, `OWNER_ACCESS_CODE=${ownerCode}\nFIXTURE_KEY_A=${fixtureKey}\nFIXTURE_KEY_B=${otherKey}\n`,
    { mode: 0o600 });
  const wrangler = 'node_modules/wrangler/bin/wrangler.js';
  function wrangle(...args) {
    return execFileSync(process.execPath, [wrangler, ...args, ...config], { stdio: 'pipe' });
  }
  let worker;
  t.after(async () => {
    if (worker?.pid && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise((resolve) => worker.once('close', resolve));
      worker.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  if (previousSeed) {
    const previousMigrations = join(dir, 'previous-migrations');
    const previousConfig = join(dir, 'wrangler.previous.json');
    await mkdir(previousMigrations);
    for (const migration of ['0001_operations.sql', '0003_synced_query_fixture.sql']) {
      await copyFile(join('fixture-migrations', migration), join(previousMigrations, migration));
    }
    await writeFile(previousConfig, JSON.stringify({
      name: 'activity-logger-query-fixture',
      main: resolve('src/fixture-sync.ts'), compatibility_date: '2026-11-30',
      d1_databases: [{ binding: 'SYNC', database_name: 'activity-logger-query-sync-fixture',
        migrations_dir: 'previous-migrations' }],
    }));
    const previous = ['--config', previousConfig, '--local', '--persist-to', dir];
    execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'SYNC', ...previous], { stdio: 'pipe' });
    const seedSql = typeof previousSeed === 'function' ? previousSeed(ownerCode) : previousSeed;
    execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'SYNC', '--command', seedSql, ...previous], {
      stdio: 'pipe',
    });
  }
  wrangle('d1', 'migrations', 'apply', 'SYNC');
  wrangle('d1', 'execute', 'SYNC', '--file', 'fixtures/synced-query.sql');
  const port = await new Promise((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  worker = spawn(process.execPath, [wrangler, 'dev', ...(clock ? ['test/query-clock-worker.ts'] : []),
    ...config, '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--env-file', envFile, '--var', `PUBLIC_ORIGIN:${origin}`, '--var', 'ENABLE_DCR:true'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  // Wrangler output can contain browser and credential details. Keep it out of the test report.
  worker.stdout.resume();
  worker.stderr.resume();
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && worker.exitCode === null && worker.signalCode === null) {
    const ready = await fetch(`${origin}/v1/fixture`, {
      headers: { Authorization: `Bearer ${fixtureKey}` },
      signal: AbortSignal.timeout(5_000),
    }).then((response) => response.ok, () => false);
    if (ready) {
      return { origin, ownerCode, fixtureKey, wrangle };
    }
    await delay(100);
  }
  throw new Error('The local query Worker did not start');
}

export async function registerClient(origin) {
  const redirectUri = 'http://127.0.0.1:49152/callback';
  const registration = await readJson(await fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'OpenCode · Home server <fixture>', redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
  }));
  return { clientId: registration.client_id, redirectUri };
}

export async function authorize(t, worker, registration, scope, { offline = true, connectionLabel, grantWrite = false, grantSecret = false, grantMedia = false, providers = false, admin = false, playbooks = false } = {}) {
  const { origin, ownerCode } = worker;
  const { clientId, redirectUri } = registration;
  const resource = `${origin}/mcp`;
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL('/authorize', origin);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, resource, response_type: 'code',
    scope: offline ? `${scope} offline_access` : scope, state: 'test-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const page = await fetch(url, { redirect: 'manual' });
  const body = await page.text();
  assert.equal(page.status, 200, 'OAuth consent page opened');
  const cookie = page.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ');
  const handle = body.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(cookie && handle);
  const fields = { handle, code: ownerCode, decision: 'approve' };
  if (connectionLabel !== undefined) fields.connection_label = connectionLabel;
  if (grantWrite) fields.grant_write = '1';
  if (grantSecret) fields.grant_secret = '1';
  if (grantMedia) fields.grant_media = '1';
  if (providers) fields.grant_providers = '1';
  if (admin) fields.grant_candy_admin = '1';
  if (playbooks) fields.grant_playbooks = '1';
  const completed = await fetch(url, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: origin },
    body: new URLSearchParams(fields),
  });
  assert.equal(completed.status, 302);
  const callback = new URL(completed.headers.get('Location'));
  assert.equal(callback.searchParams.get('state'), 'test-state');
  const tokens = await readJson(await fetch(`${origin}/oauth/token`, {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
      code: callback.searchParams.get('code'), code_verifier: verifier, resource,
    }),
  }));
  assert.ok(tokens.access_token && tokens.refresh_token);
  return { ...await authorizeTools(t, worker, tokens.access_token), tokens, registration, consentHtml: body };
}

export async function authorizeTools(t, worker, accessToken, headers = {}) {
  const client = new Client({ name: 'query-fixture-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', worker.origin), {
    requestInit: { headers: { ...headers, Authorization: `Bearer ${accessToken}` } },
  }));
  t.after(() => client.close());
  // Listing tools primes the SDK's validation of call results against their output schemas.
  const { tools } = await client.listTools();
  assert.ok(tools.length > 0);
  for (const tool of tools) assert.equal(tool.outputSchema?.type, 'object', tool.name);
  return { client, call: (name, args) => client.callTool({ name, arguments: args }) };
}

export function onlyText(result) {
  assert.notEqual(result.isError, true, result.content[0]?.text);
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object');
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  return result.structuredContent;
}

export async function submitApproval(url, fields) {
  return fetch(url, { method: 'POST', headers: { Origin: new URL(url).origin },
    body: new URLSearchParams(fields) });
}

async function readJson(response) {
  assert.ok(response.ok, `Expected a successful response, got HTTP ${response.status}`);
  return response.json();
}
