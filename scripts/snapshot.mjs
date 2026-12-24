import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const base = process.env.INIT_CWD ?? process.cwd();
export const remote = process.env.KOLKO_BACKUP_REMOTE?.replace(/\/+$/, '');
export const destination = remote || (process.env.KOLKO_BACKUP_DIR && resolve(base, process.env.KOLKO_BACKUP_DIR));

export function options(flags) {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  return parseArgs({ args, options: { force: { type: 'boolean' }, ...flags } }).values;
}

export function rclone(args, stdout = 'inherit') {
  const listing = args[0] === 'lsf';
  const result = spawnSync('rclone', args, {
    stdio: ['ignore', stdout, listing ? 'pipe' : 'inherit'],
    env: { ...process.env, RCLONE_IMMUTABLE: 'true' },
  });
  if (result.error?.code === 'ENOENT') throw new Error('rclone not found. Run brew install rclone.');
  if (result.error) throw result.error;
  if (listing && result.status === 3) return false;
  if (result.stderr?.length) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`rclone ${args[0]} failed for ${args[1]}`);
  return true;
}

export function checkBlobId(id) {
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
    throw new Error('Invalid blob ID');
  }
}

export async function fingerprint(path) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}
