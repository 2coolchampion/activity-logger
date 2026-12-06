import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function startStagingWorker(t, { activation = false, previousStage, entrypoint } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'activity-logger-stage-'));
  const config = ['--config', 'wrangler.staging-fixture.jsonc', '--local', '--persist-to', dir];
  const ownerCode = randomBytes(32).toString('hex');
  const fixtureKey = randomBytes(32).toString('hex');
  const otherKey = randomBytes(32).toString('hex');
  const stageKey = randomBytes(32).toString('hex');
  const envFile = join(dir, '.dev.vars');
  await writeFile(envFile,
    `OWNER_ACCESS_CODE=${ownerCode}\nFIXTURE_KEY_A=${fixtureKey}\nFIXTURE_KEY_B=${otherKey}\nMIGRATION_STAGE_KEY=${stageKey}\n`,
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
  if (previousStage) {
    // Use the exact #31 D1 migration filename so Wrangler creates its original ledger and table.
    const previousConfig = join(dir, 'wrangler.staging-v1.json');
    await writeFile(previousConfig, JSON.stringify({
      name: 'activity-logger-staging-fixture',
      main: resolve('src/staging-fixture.ts'),
      compatibility_date: '2026-11-30',
      d1_databases: [{ binding: 'STAGE', database_name: 'activity-logger-stage-fixture',
        migrations_dir: resolve('test/fixtures/staging-v1') }],
    }));
    const previous = ['--config', previousConfig, '--local', '--persist-to', dir];
    execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'STAGE', ...previous], { stdio: 'pipe' });
    execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'STAGE', '--command', previousStage, ...previous], {
      stdio: 'pipe',
    });
  }
  for (const binding of ['STAGE', 'NOTES']) wrangle('d1', 'migrations', 'apply', binding);
  wrangle('d1', 'execute', 'NOTES', '--file', 'fixtures/synced-query-legacy-setup.sql');
  if (!activation) wrangle('d1', 'execute', 'STAGE', '--file', 'fixtures/synced-query.sql');
  wrangle('d1', 'execute', 'NOTES', '--file', 'fixtures/synced-query-legacy.sql');
  const port = await new Promise((resolve, reject) => {
    const reservation = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const port = reservation.address().port;
      reservation.close(() => resolve(port));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  worker = spawn(process.execPath, [wrangler, 'dev', ...(entrypoint ? [entrypoint] : []), ...config, '--ip', '127.0.0.1', '--port', String(port),
    '--env-file', envFile, '--var', `PUBLIC_ORIGIN:${origin}`, '--var', 'ENABLE_DCR:true'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout.resume();
  worker.stderr.resume();
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && worker.exitCode === null && worker.signalCode === null) {
    const ready = await fetch(`${origin}/v1/staging-fixture`, {
      headers: { Authorization: `Bearer ${stageKey}` },
      signal: AbortSignal.timeout(5_000),
    }).then((response) => response.ok, () => false);
    if (ready) return { dir, origin, ownerCode, fixtureKey, otherKey, stageKey, wrangle };
    await delay(100);
  }
  throw new Error('The local staging Worker did not start');
}

// The Android app sees the same HTTPS path as a fixture deployment. Fault injection stays in the test relay.
export async function stageHttpsRelay(t, { dir, origin }, { afterSnapshot } = {}) {
  const certPath = join(dir, 'stage-relay.pem');
  const keyPath = join(dir, 'stage-relay.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=activity-logger-stage-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = await readFile(certPath);
  const requests = [];
  const activationRequests = [];
  const liveRequests = [];
  const fixtureRequests = [];
  const faults = new Map();
  let holdStatusAfterActivation = false;
  let holdFinishStatus = false;
  const finishRequests = [];
  let liveGate;
  const relay = createHttpsServer({ cert, key: await readFile(keyPath) }, async (incoming, outgoing) => {
    try {
      const chunks = [];
      if (incoming.method === 'POST') for await (const chunk of incoming) chunks.push(chunk);
      const body = incoming.method === 'POST' ? Buffer.concat(chunks).toString('utf8') : undefined;
      const operation = incoming.url.split('/').at(-1);
      const attempt = { method: incoming.method, path: incoming.url, body };
      const path = operation === 'activation' && incoming.method === 'GET' ? 'activation-status' : operation;
      if (operation === 'batches') requests.push(attempt);
      if (operation === 'activation') activationRequests.push(attempt);
      if (operation === 'live-batches') liveRequests.push(attempt);
      if (incoming.url.startsWith('/v1/fixture/')) fixtureRequests.push(attempt);
      const interruption = faults.get(path);
      if (['finish', 'cancel', 'rollback', 'reconcile'].includes(operation)) finishRequests.push(attempt);
      if (liveGate && operation === 'live-batches') {
        liveGate.entered.resolve(attempt);
        await liveGate.release.promise;
        liveGate = undefined;
      }
      if (liveGate && operation === 'rollback') await liveGate.entered.promise;
      if (interruption === 'before-commit') {
        outgoing.socket.destroy();
        return;
      }
      const response = await fetch(origin + incoming.url, {
        method: incoming.method,
        headers: {
          ...(incoming.headers.authorization ? { authorization: incoming.headers.authorization } : {}),
          ...(incoming.headers['content-type'] ? { 'content-type': incoming.headers['content-type'] } : {}),
        },
        body,
      });
      const result = await response.text();
      attempt.status = response.status;
      if (response.ok && incoming.url === '/v1/fixture/snapshot') await afterSnapshot?.();
      if (interruption === 'after-commit' && response.ok) {
        if (path === 'activation' && holdStatusAfterActivation) faults.set('activation-status', 'before-commit');
        if ((path === 'cancel' || path === 'rollback') && holdFinishStatus) faults.set('finish', 'before-commit');
        outgoing.socket.destroy();
        return;
      }
      outgoing.writeHead(response.status, { 'Content-Type': 'application/json' }).end(result);
    } catch {
      outgoing.writeHead(502).end('{}');
    }
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
  });
  return {
    origin: `https://127.0.0.1:${relay.address().port}`,
    cert,
    requests,
    activationRequests,
    liveRequests,
    fixtureRequests,
    interruptBatches(when) { faults.set('batches', when); },
    interruptActivation(when, { holdStatus = false } = {}) {
      faults.set('activation', when);
      holdStatusAfterActivation = holdStatus;
    },
    interruptStatus(when) { faults.set('activation-status', when); },
    interruptLive(when) { faults.set('live-batches', when); },
    finishRequests,
    interruptFinish(action, when) {
      faults.set(action, when);
      holdFinishStatus = when === 'after-commit';
    },
    interruptFinishStatus(when) { faults.set('finish', when); },
    holdLiveBeforeCommit() {
      liveGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
      return { entered: liveGate.entered.promise, release: liveGate.release.resolve };
    },
  };
}
