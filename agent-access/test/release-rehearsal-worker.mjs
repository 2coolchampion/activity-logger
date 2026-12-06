import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function createRehearsal(t, config, entry) {
  const dir = await mkdtemp(join(tmpdir(), 'activity-logger-release-rehearsal-'));
  let child;
  async function stop() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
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
  const fixtureKey = randomBytes(32).toString('hex');
  const credentials = join(dir, 'synthetic-credentials');
  await writeFile(credentials, `OWNER_ACCESS_CODE=${ownerCode}\nFIXTURE_KEY_A=${fixtureKey}\n`, { mode: 0o600 });
  const wrangler = 'node_modules/wrangler/bin/wrangler.js';
  const args = ['--config', config, '--local', '--persist-to', dir];
  function wrangle(...command) {
    return execFileSync(process.execPath, [wrangler, ...command, ...args], { stdio: 'pipe' });
  }
  async function wrangleAsync(...command) {
    // Fault injection between requests keeps the HTTP event loop free to handle
    // idle connections closing while Wrangler runs.
    const { stdout } = await exec(process.execPath, [wrangler, ...command, ...args], { encoding: 'buffer' });
    return stdout;
  }
  wrangle('d1', 'migrations', 'apply', 'NOTES');
  wrangle('d1', 'execute', 'NOTES', '--file', 'fixtures/sample-notes.sql');
  async function start(vars = {}) {
    await stop();
    child = spawn(process.execPath, [wrangler, 'dev', ...(entry ? [entry] : []), ...args, '--ip', '127.0.0.1', '--port', String(port),
      '--env-file', credentials, '--var', `PUBLIC_ORIGIN:${origin}`, '--var', 'ENABLE_DCR:true',
      ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume();
    child.stderr.resume();
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (await fetch(origin + '/health', { signal: AbortSignal.timeout(5_000) }).then((response) => response.ok, () => false)) return;
      await delay(100);
    }
    throw new Error('The local release rehearsal Worker did not start');
  }
  return { dir, origin, ownerCode, fixtureKey, start, wrangle, wrangleAsync };
}
