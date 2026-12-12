import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const root = fileURLToPath(new URL('../../', import.meta.url));
export const database = process.env.STEP0_POSTGRES_URL ||
  'postgres://step0:step0password@127.0.0.1:54329/step0_journal';

export async function port() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP port');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return String(address.port);
}

const children: ChildProcess[] = [];
let state: string;
export function start(cwd: string, file: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(join(root, file), args, {
    cwd: join(root, cwd), stdio: 'inherit', detached: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...env },
  });
  children.push(child);
}

export async function startServers() {
  state = await mkdtemp(join(tmpdir(), 'step0-browser-'));
  const [workerPort, vitePort] = await Promise.all([port(), port()]);
  const worker = 'http://' + host + ':' + workerPort;
  const web = 'http://' + host + ':' + vitePort;
  start('agent-access', 'agent-access/node_modules/.bin/wrangler', [
    'dev', '--local', '--config', 'wrangler.step0.jsonc', '--ip', host, '--port', workerPort,
    '--persist-to', state, '--var', 'STEP0_ALLOWED_ORIGIN:' + web,
  ], { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_STEP0_HYPERDRIVE: database });
  start('web', 'node_modules/.bin/vite', ['--host', host, '--port', vitePort, '--strictPort'],
    { VITE_STEP0_ORIGIN: worker, VITE_STEP0_ENABLED: 'false' });
  const urls = [worker + '/v1/step0/streams/health/projection', web];
  await Promise.all(urls.map(async url => {
    for (let i = 0; i < 200; i++) {
      if (children.some(c => c.exitCode !== null || c.signalCode)) break;
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      await sleep(150);
    }
    throw new Error('Failed to start ' + url);
  }));
  return { worker, web };
}

export async function stopServers() {
  await Promise.all(children.splice(0).map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return;
    const stopped = new Promise(resolve => child.once('exit', resolve));
    process.kill(-child.pid, 'SIGTERM');
    const timer = setTimeout(() => {
      if (child.pid && child.exitCode === null && !child.signalCode) process.kill(-child.pid, 'SIGKILL');
    }, 3000);
    await stopped;
    clearTimeout(timer);
  }));
  if (state) await rm(state, { recursive: true, force: true });
}
