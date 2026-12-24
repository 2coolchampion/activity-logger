import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export async function runBackup({ dir, ifConfigured = false } = {}) {
  const { KOLKO_BACKUP_REMOTE: remote, KOLKO_BACKUP_DIR: local } = process.env;
  if (ifConfigured && !remote && !local) return;
  const base = process.env.INIT_CWD ?? process.cwd();
  const source = resolve(base, dir ?? process.env.KOLKO_DATA_DIR ?? '.kolko-data');
  const database = join(source, 'kolko.db');
  if (!existsSync(database)) {
    if (!ifConfigured) console.log('No kolko.db to back up.');
    return;
  }
  if (!remote && !local) {
    throw new Error('brew install rclone\nrclone config\nexport KOLKO_BACKUP_REMOTE=gdrive:kolko-backups');
  }

  const { DatabaseSync } = await import('node:sqlite');
  const staging = mkdtempSync(join(tmpdir(), 'kolko-backup-'));
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.prepare('VACUUM INTO ?').run(join(staging, 'kolko.db'));
    } finally { db.close(); }
    const blobs = join(source, 'blobs');
    if (existsSync(blobs) && readdirSync(blobs).length) {
      cpSync(blobs, join(staging, 'blobs'), { recursive: true });
    }

    const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
    if (remote) {
      const result = spawnSync('rclone', ['copy', staging, remote + '/' + stamp], {
        stdio: 'inherit', env: { ...process.env, RCLONE_IMMUTABLE: 'true' },
      });
      if (result.error?.code === 'ENOENT') throw new Error('rclone not found. Run brew install rclone.');
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error('rclone copy failed');
    } else {
      const root = resolve(base, local);
      mkdirSync(root, { recursive: true });
      const target = join(root, stamp);
      mkdirSync(target);
      cpSync(staging, target, { recursive: true });
    }
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--') args.shift();
    const { values } = parseArgs({ args, options: { dir: { type: 'string' }, 'if-configured': { type: 'boolean' } } });
    await runBackup({ dir: values.dir, ifConfigured: values['if-configured'] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
