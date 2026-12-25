import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';

const { KOLKO_DATA_DIR, KOLKO_BACKUP_REMOTE, KOLKO_BACKUP_DIR } = process.env;
const dir = resolve(process.env.INIT_CWD ?? process.cwd(), KOLKO_DATA_DIR ?? '.kolko-data');
const configured = (KOLKO_BACKUP_REMOTE || KOLKO_BACKUP_DIR) && basename(dir) !== '.kolko-sandbox';
const port = process.env.KOLKO_SERVER_PORT || process.env.PORT || '3001';
const web = createRequire(new URL('../web/package.json', import.meta.url));
const vite = join(dirname(web.resolve('vite/package.json')), 'bin/vite.js');
const children = [
  spawn(process.execPath, ['packages/server/src/cli.ts'], { stdio: 'inherit', env: { ...process.env, PORT: port } }),
  spawn(process.execPath, [vite, 'web'], { stdio: 'inherit' }),
];

let stoppingAt;
let cancelBackup;
function startBackup() {
  if (!configured) return;
  // Keep staging removable even when a timeout kills both Node and rclone.
  try {
    const temp = mkdtempSync(join(tmpdir(), 'kolko-dev-'));
    const child = spawn(process.execPath, ['scripts/backup.mjs', '--if-configured'], {
      stdio: 'inherit', detached: true, env: { ...process.env, TMPDIR: temp },
    });
    const clean = () => rmSync(temp, { recursive: true, force: true });
    const cancel = () => {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') console.error(error.message); }
      clean();
    };
    cancelBackup = cancel;
    child.on('error', error => console.error('Backup failed:', error.message));
    child.once('close', (code, signal) => {
      if (code || signal) console.error('Backup failed:', signal || code);
      if (cancelBackup === cancel) cancelBackup = undefined;
      clean();
    });
  } catch (error) { console.error('Backup failed:', error.message); }
}

const closed = children.map(child => new Promise(done => {
  child.once('close', code => {
    done();
    if (stoppingAt === undefined) {
      process.exitCode = code === 130 ? 0 : (code ?? 0);
      stop();
    }
  });
}));

async function stop() {
  if (stoppingAt !== undefined) {
    // A child close, terminal SIGINT and pnpm's forwarded signal can all come from one Ctrl+C.
    if (performance.now() - stoppingAt < 500) return;
    cancelBackup?.();
    for (const child of children) child.kill('SIGKILL');
    process.exit(1);
  }
  stoppingAt = performance.now();
  for (const child of children) child.kill();
  const force = setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
  }, 2000);
  await Promise.all(closed);
  clearTimeout(force);
  cancelBackup?.();
  if (configured) console.log('Running shutdown backup... (press Ctrl+C again to skip)');
  startBackup();
  if (cancelBackup) setTimeout(() => cancelBackup?.(), 15000).unref();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
startBackup();
