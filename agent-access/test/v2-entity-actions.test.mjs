import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createUiActionClient } from '@activity-logger/core';
import { runCli } from '@activity-logger/core/cli';
import { runCoreMigrations } from '@activity-logger/core/migrations';
import { Client } from 'pg';
import { authorize, onlyText, registerClient } from './query-worker.mjs';
import { createRehearsal } from './release-rehearsal-worker.mjs';

// Hyperdrive reconstructs the connection URL. A disposable login keeps search_path
// scoped to this test even when URL options are stripped.
async function startGraph(t) {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres');
  const db = new Client({ connectionString: url.href });
  await db.connect();
  const schema = 'actions_' + randomBytes(12).toString('hex');
  const dir = await mkdtemp(join(tmpdir(), 'graph-'));
  t.after(async () => {
    try {
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.query(`DROP ROLE IF EXISTS ${schema}`);
    } finally {
      await db.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
  await runCoreMigrations(db, { schema });
  url.username = schema;
  url.password = randomBytes(24).toString('hex');
  await db.query(`CREATE ROLE ${schema} LOGIN PASSWORD '${url.password}'`);
  await db.query(`ALTER ROLE ${schema} SET search_path TO ${schema}`);
  await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${schema}`);
  await db.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${schema} TO ${schema}`);
  await db.query(`SET search_path TO ${schema}`);
  const config = JSON.parse(await readFile('wrangler.release-rehearsal.jsonc', 'utf8'));
  config.main = resolve(config.main);
  config.d1_databases[0].migrations_dir = resolve('fixture-migrations');
  config.vars.GRAPH_ACTIONS_ENABLED = 'true';
  config.hyperdrive = [
    { binding: 'GRAPH_DB', id: randomBytes(16).toString('hex'), localConnectionString: url.href },
  ];
  const path = join(dir, 'wrangler.json');
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const worker = await createRehearsal(t, path);
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', resolve('fixtures/release-rehearsal.sql'));
  await worker.start();
  return { worker, db };
}

test('one authorized operation across the UI, HTTP, CLI and MCP', { timeout: 120000 }, async (t) => {
  const { worker, db } = await startGraph(t);
  const { origin } = worker;
  const registration = await registerClient(origin);
  const agent = await authorize(t, worker, registration, 'graph:write graph:read');
  const authorization = 'Bearer ' + agent.tokens.access_token;
  const login = async (code, allow_secret) => {
    const response = await fetch(origin + '/v2/session/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, allow_secret }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie');
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=43200'])
      assert.ok(cookie.includes(part));
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return { cookie: cookie.split(';')[0], ...(await response.json()) };
  };
  const session = await login(worker.ownerCode);
  const uiFor = (session) => createUiActionClient({
    baseUrl: origin,
    fetch: (url, init) => {
      assert.equal(init.credentials, 'include');
      return fetch(url, {
        ...init,
        headers: { ...Object.fromEntries(init.headers), Cookie: session.cookie, Origin: origin },
      });
    },
  });
  const ui = uiFor(session);
  const input = { operation_id: crypto.randomUUID() };
  const created = await ui.invoke('entity_create', input);
  const post = (payload, headers = {}) =>
    fetch(origin + '/v2/actions/entity_create', {
      method: 'POST',
      headers: { authorization, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
  assert.deepEqual(await (await post(input)).json(), created);
  const lines = [];
  assert.equal(
    await runCli(['invoke', 'entity_create', '--input', JSON.stringify(input)], {
      baseUrl: origin,
      fetch,
      token: agent.tokens.access_token,
      stdout: (line) => lines.push(line),
      stderr: () => {},
    }),
    0,
  );
  assert.deepEqual(JSON.parse(lines[0]), created);
  assert.deepEqual(onlyText(await agent.call('entity_create', input)), created);
  assert.equal((await db.query('SELECT 1 FROM entities')).rowCount, 1);
  assert.equal((await db.query('SELECT 1 FROM action_operations')).rowCount, 1);
  const update = {
    operation_id: crypto.randomUUID(),
    entity_id: created.entity_id,
    base_revision: 1,
    sync_policy: 'lazy',
  };
  const [updated, retry] = await Promise.all([
    ui.invoke('entity_update', update),
    agent.call('entity_update', update).then(onlyText),
  ]);
  assert.equal(updated.status, 'updated');
  assert.equal(updated.revision, 2);
  assert.deepEqual(retry, updated);
  const stale = await agent.call('entity_update', { ...update, operation_id: crypto.randomUUID() });
  assert.deepEqual(onlyText(stale), { status: 'conflict', entity_id: created.entity_id, current_revision: 2 });
  assert.deepEqual(
    await ui.invoke('entity_get', { entity_id: created.entity_id }),
    onlyText(await agent.call('entity_get', { entity_id: created.entity_id })),
  );

  const { tools } = await agent.client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['entity_create', 'entity_get', 'entity_update'],
  );
  assert.equal(tools[0].outputSchema.additionalProperties, false);
  assert.equal((await post({ ...input, is_secret: true })).status, 409);
  for (const header of ['X-Tenant-Id', 'X-Connection-Id', 'X-Actor-Id', 'X-Scopes']) {
    assert.equal((await post(input, { [header]: 'forged' })).status, 400);
  }
  assert.equal((await post(input, { Origin: 'https://invalid.test' })).status, 403);
  assert.equal((await post({ ...input, tenant_id: session.tenant_id })).status, 400);
  const discovery = await fetch(origin + '/v2/actions', { headers: { authorization } });
  assert.equal(discovery.headers.get('cache-control'), 'private, no-store');
  assert.match(discovery.headers.get('vary'), /Authorization, Cookie/i);
  assert.deepEqual(
    (await discovery.json()).actions.map((a) => a.name),
    tools.map((a) => a.name),
  );
  const mcpHeaders = await fetch(origin + '/mcp');
  assert.equal(mcpHeaders.headers.get('cache-control'), 'private, no-store');
  assert.equal(mcpHeaders.status, 401);
  const reader = await authorize(t, worker, registration, 'graph:read');
  assert.deepEqual(
    (await reader.client.listTools()).tools.map((tool) => tool.name),
    ['entity_get'],
  );
  assert.equal((await post(input, { authorization: 'Bearer ' + reader.tokens.access_token })).status, 403);
  const legacy = await authorize(t, worker, registration, 'notes:synced-query');
  assert.equal((await post(input, { authorization: 'Bearer ' + legacy.tokens.access_token })).status, 403);
  assert.ok((await legacy.client.listTools()).tools.every((tool) => !tool.name.startsWith('entity_')));
  const mixed = await authorize(t, worker, registration, 'notes:synced-query graph:read graph:read-secret', {
    grantSecret: true,
  });
  const pending = onlyText(
    await mixed.call('request_synced_notes', { from: '2026-11-28', to: '2026-11-29', time_zone: 'UTC' }),
  );
  assert.equal(pending.status, 'pending');
  const optedIn = uiFor(await login(worker.ownerCode, true));
  const secret = await optedIn.invoke('entity_create', { operation_id: crypto.randomUUID(), is_secret: true });
  const target = { entity_id: secret.entity_id };
  const missing = { status: 'not_found', ...target };
  assert.deepEqual(await ui.invoke('entity_get', target), missing);
  assert.equal((await optedIn.invoke('entity_get', target)).is_secret, true);
  assert.deepEqual(onlyText(await agent.call('entity_get', target)), missing);
  assert.deepEqual(
    onlyText(
      await agent.call('entity_update', {
        ...target,
        operation_id: crypto.randomUUID(),
        base_revision: 2,
        is_secret: false,
      }),
    ),
    missing,
  );
  assert.equal(onlyText(await mixed.call('entity_get', target)).is_secret, true);

  for (const scope of ['notes:read', 'graph:read-secret', 'graph:read graph:read-secret']) {
    const url = new URL('/authorize', origin);
    url.search = new URLSearchParams({
      scope,
      client_id: registration.clientId,
      redirect_uri: registration.redirectUri,
      response_type: 'code',
      resource: origin + '/mcp',
      state: 'test',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(randomBytes(32)).digest('base64url'),
    });
    const page = await fetch(url, { redirect: 'manual' });
    if (scope.includes(' ')) {
      const html = await page.text();
      assert.match(html, /name="grant_secret"/);
      const cookie = page.headers
        .getSetCookie()
        .map((item) => item.split(';')[0])
        .join('; ');
      const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
      const denied = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: { Cookie: cookie, Origin: origin },
        body: new URLSearchParams({ handle, decision: 'approve', code: worker.ownerCode }),
      });
      assert.equal(denied.status, 400);
      assert.equal((await denied.json()).error, 'invalid_scope');
    } else {
      assert.equal(page.status, 302);
      assert.equal(new URL(page.headers.get('location')).searchParams.get('error'), 'invalid_scope');
    }
  }

  const getSession = (cookie) => fetch(origin + '/v2/session', { headers: { cookie } });
  assert.equal((await getSession(session.cookie)).status, 200);
  const rotated = randomBytes(32).toString('hex');
  await writeFile(join(worker.dir, 'synthetic-credentials'), `OWNER_ACCESS_CODE=${rotated}\n`, { mode: 0o600 });
  await worker.start();
  assert.equal((await getSession(session.cookie)).status, 401);
  assert.equal((await post(input)).status, 401);
  assert.equal((await fetch(origin + '/mcp', { headers: { authorization } })).status, 401);
  const refresh = await fetch(origin + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: registration.clientId,
      refresh_token: agent.tokens.refresh_token,
      resource: origin + '/mcp',
    }),
  });
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, 'invalid_grant');
  const fresh = await login(rotated);
  assert.equal(fresh.tenant_id, session.tenant_id);
  const next = await authorize(t, { ...worker, ownerCode: rotated }, registration, 'graph:read');
  assert.equal(onlyText(await next.call('entity_get', { entity_id: created.entity_id })).status, 'found');
  const logout = await fetch(origin + '/v2/session/logout', {
    method: 'POST',
    headers: { Origin: origin, Cookie: fresh.cookie },
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await getSession(fresh.cookie)).status, 401);
});

test('without graph bindings release OAuth and synced tools remain available', { timeout: 60000 }, async (t) => {
  const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', 'fixtures/release-rehearsal.sql');
  await worker.start();
  assert.equal((await fetch(worker.origin + '/v2/actions')).status, 404);
  const legacy = await authorize(t, worker, await registerClient(worker.origin), 'notes:synced-query');
  assert.deepEqual((await legacy.client.listTools()).tools.map((tool) => tool.name).sort(), [
    'get_synced_notes',
    'list_synced_notes',
    'request_synced_notes',
  ]);
});
