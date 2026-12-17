import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const root = fileURLToPath(new URL('../../', import.meta.url));

export async function port() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP port');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return String(address.port);
}

const children: ChildProcess[] = [];
export function start(cwd: string, file: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(join(root, file), args, {
    cwd: join(root, cwd), stdio: 'inherit', detached: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...env },
  });
  children.push(child);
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
}
