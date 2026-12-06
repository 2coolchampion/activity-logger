import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { join } from 'node:path';

const snapshotPath = '/v1/replacement/snapshot';

export async function enrollmentHttpsRelay(t, worker, snapshotReply, {
  startPath = '/v1/replacement/start', batchPath, activationPath, stopPath, allowRequest = () => true,
} = {}) {
  const certPath = join(worker.dir, 'enrollment-relay.pem');
  const keyPath = join(worker.dir, 'enrollment-relay.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=activity-logger-enrollment-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = await readFile(certPath);
  const requests = [];
  const failures = [];
  let origin;
  let interruptBatch;
  let dropActivationReply = false;
  let dropStopReply = false;
  let installationAuthorization;
  const relay = createServer({ cert, key: await readFile(keyPath) }, async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url, origin);
      assert.equal(url.origin, origin);
      const attempt = { method: incoming.method, path: url.pathname, search: url.searchParams,
        version: incoming.headers['x-fixture-sync-version'] };
      requests.push(attempt);
      if (!allowRequest(url, incoming.method)) {
        await readBody(incoming);
        attempt.status = 503;
        outgoing.writeHead(attempt.status).end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value !== 'string' || hopHeaders.has(name)) continue;
        // The Worker checks same-origin POSTs against its internal Wrangler origin.
        headers.set(name, name === 'origin' && value === origin ? worker.origin : value);
      }
      const body = await readBody(incoming);
      if (batchPath && batchPath.test(url.pathname)) {
        attempt.batch = body.toString('utf8');
        if (interruptBatch === 'before-commit') {
          attempt.interrupted = interruptBatch;
          outgoing.socket.destroy();
          return;
        }
      }
      const response = await fetch(worker.origin + url.pathname + url.search, {
        method: incoming.method, headers, body: body.length ? body : undefined, redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      attempt.status = response.status;
      let result = await response.text();
      if (response.ok && url.pathname === startPath) {
        const started = JSON.parse(result);
        const signIn = new URL(started.signInUrl);
        assert.equal(signIn.origin, worker.origin);
        started.signInUrl = origin + signIn.pathname + signIn.search;
        attempt.started = started;
        result = JSON.stringify(started);
      }
      if (attempt.batch && response.ok) installationAuthorization = headers.get('authorization');
      if (batchPath && response.ok && url.pathname.endsWith('/checkpoint')) attempt.checkpoint = JSON.parse(result);
      if (activationPath?.test(url.pathname)) {
        const confirming = incoming.method === 'POST';
        if (confirming) attempt.confirmation = JSON.parse(body);
        if (response.ok) attempt.activation = JSON.parse(result);
        if (confirming && response.ok && dropActivationReply) {
          attempt.interrupted = 'after-commit';
          outgoing.socket.destroy();
          return;
        }
      }
      if (response.ok && incoming.method === 'POST' && stopPath?.test(url.pathname)) {
        attempt.stop = JSON.parse(result);
        if (dropStopReply) {
          attempt.interrupted = 'after-commit';
          outgoing.socket.destroy();
          return;
        }
      }
      if (response.ok && snapshotReply && url.pathname === snapshotPath) {
        result = JSON.stringify(await snapshotReply(JSON.parse(result)));
      }
      if (attempt.batch && response.ok && interruptBatch === 'after-commit') {
        attempt.interrupted = interruptBatch;
        outgoing.socket.destroy();
        return;
      }
      const responseHeaders = Object.fromEntries([...response.headers].filter(([name]) => !hopHeaders.has(name)));
      outgoing.writeHead(response.status, responseHeaders).end(result);
      attempt.replied = true;
    } catch (error) {
      failures.push(error);
      outgoing.writeHead(502).end();
    }
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${relay.address().port}`;
  t.after(async () => {
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
    assert.deepEqual(failures, [], 'The HTTPS relay must forward the fixture traffic');
  });
  return {
    origin, cert, requests,
    interruptBatches(when) { interruptBatch = when; },
    dropActivationReply(drop) { dropActivationReply = drop; },
    dropStopReply(drop) { dropStopReply = drop; },
    browserRequest: (url, options) => trustedRequest(cert, url, options),
    requestAsInstallation(path) {
      assert.ok(installationAuthorization, 'The fixture must observe an authorized Android batch first');
      const url = new URL(path, worker.origin);
      assert.equal(url.origin, worker.origin);
      return fetch(url, { headers: { Authorization: installationAuthorization }, signal: AbortSignal.timeout(15_000) });
    },
  };
}

const hopHeaders = new Set([
  'accept-encoding', 'connection', 'content-encoding', 'content-length', 'host', 'keep-alive', 'transfer-encoding',
]);

async function readBody(message) {
  const chunks = [];
  for await (const chunk of message) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function trustedRequest(cert, url, { method = 'GET', headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { ca: cert, method, headers, timeout: 15_000 }, async (incoming) => {
      try {
        resolve({ status: incoming.statusCode, headers: incoming.headers, body: (await readBody(incoming)).toString() });
      } catch (error) {
        reject(error);
      }
    });
    outgoing.once('error', reject);
    outgoing.once('timeout', () => outgoing.destroy(new Error('The fixture browser request timed out')));
    outgoing.end(body);
  });
}
