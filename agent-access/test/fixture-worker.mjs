import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function startFixtureWorker(t, { supportedVersions = '1,2' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'activity-logger-sync-'));
  let child;
  let relay;
  let androidOffline = false;
  const androidWrites = [];
  const androidRequests = [];
  t.after(async () => {
    if (relay) {
      relay.closeAllConnections();
      await new Promise((resolve) => relay.close(resolve));
    }
    await stopWorker();
    await rm(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    const reservation = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = reservation.address();
      reservation.close(() => resolve(port));
    });
  });
  const workerOrigin = `http://127.0.0.1:${port}`;
  const key = { a: randomBytes(32).toString('hex'), b: randomBytes(32).toString('hex') };
  const envFile = join(dir, '.dev.vars');
  const wrangler = ['node_modules/wrangler/bin/wrangler.js'];
  const config = ['--config', 'wrangler.fixture.jsonc', '--local', '--persist-to', dir];
  execFileSync(process.execPath, [...wrangler, 'd1', 'migrations', 'apply', 'SYNC', ...config], { stdio: 'pipe' });

  async function stopWorker() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await exited;
    }
  }

  async function restartWorker(versions, { revokeAndroid = false } = {}) {
    await stopWorker();
    const enrolledAndroidKey = revokeAndroid ? randomBytes(32).toString('hex') : key.a;
    await writeFile(envFile, `FIXTURE_KEY_A=${enrolledAndroidKey}\nFIXTURE_KEY_B=${key.b}\n`, { mode: 0o600 });
    child = spawn(process.execPath, [...wrangler, 'dev', ...config, '--ip', '127.0.0.1', '--port', String(port),
      '--env-file', envFile, '--var', `FIXTURE_SUPPORTED_SYNC_VERSIONS:${versions}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Drain Wrangler's pipes without sending credential or request details to shared logs.
    child.stdout.resume();
    child.stderr.resume();
    const version = versions.split(',').at(-1);
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (await request('b', '', { version }).then((response) => response.status === 200, () => false)) return;
      await delay(100);
    }
    assert.fail(`The fixture Worker did not start with sync versions ${versions}`);
  }

  const certPath = join(dir, 'fixture.pem');
  const keyPath = join(dir, 'fixture.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=activity-logger-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = await readFile(certPath);
  relay = createHttpsServer({ cert, key: await readFile(keyPath) }, async (incoming, outgoing) => {
    const isAndroid = incoming.headers.authorization === `Bearer ${key.a}`;
    const version = incoming.headers['x-fixture-sync-version'];
    if (androidOffline && isAndroid) {
      outgoing.socket.destroy();
      return;
    }
    try {
      const chunks = [];
      if (incoming.method === 'POST') for await (const chunk of incoming) chunks.push(chunk);
      const payload = incoming.method === 'POST' ? Buffer.concat(chunks).toString('utf8') : undefined;
      const response = await fetch(workerOrigin + incoming.url, {
        method: incoming.method,
        headers: {
          ...(incoming.headers.authorization ? { authorization: incoming.headers.authorization } : {}),
          ...(version === undefined ? {} : { 'x-fixture-sync-version': version }),
          ...(incoming.headers['content-type'] ? { 'content-type': incoming.headers['content-type'] } : {}),
        },
        body: payload,
      });
      const body = await response.text();
      if (isAndroid) androidRequests.push({ path: incoming.url, status: response.status, version });
      if (incoming.url === '/v1/fixture/operations' && response.ok) {
        const result = JSON.parse(body);
        if (isAndroid) androidWrites.push({ payload, result });
        // This fault is available only in the local TLS relay. The Worker has no fault endpoint.
        if (incoming.headers['x-fixture-drop-reply'] === '1' && ['accepted', 'deleted'].includes(result.kind)) {
          outgoing.socket.destroy();
          return;
        }
      }
      outgoing.writeHead(response.status, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      outgoing.writeHead(502).end('{}');
    }
  });
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const origin = `https://127.0.0.1:${relay.address().port}`;

  function request(client, path, init = {}) {
    return new Promise((resolve, reject) => {
      const request = httpsRequest(`${origin}/v1/fixture${path}`, {
        ca: cert,
        timeout: 5000,
        method: init.method,
        headers: {
          ...(client ? { Authorization: `Bearer ${key[client]}` } : {}),
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.version === undefined ? {} : { 'X-Fixture-Sync-Version': init.version }),
          ...(init.drop ? { 'X-Fixture-Drop-Reply': '1' } : {}),
        },
      }, async (response) => {
        try {
          let text = '';
          for await (const chunk of response.setEncoding('utf8')) text += chunk;
          resolve({ status: response.statusCode, body: JSON.parse(text) });
        } catch (error) {
          reject(error);
        }
      });
      request.on('error', reject);
      request.on('timeout', () => request.destroy(new Error('Fixture request timed out')));
      request.end(init.body ? JSON.stringify(init.body) : undefined);
    });
  }
  await restartWorker(supportedVersions);
  return {
    origin, key, cert, request, restartWorker, androidWrites, androidRequests,
    androidOffline(offline) { androidOffline = offline; },
    async dropReply(client, body) {
      await assert.rejects(request(client, '/operations', { method: 'POST', body, drop: true }), { code: 'ECONNRESET' });
    },
  };
}
