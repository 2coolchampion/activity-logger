import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openKolkoStore, type KolkoStore } from '../src/store.ts';

let dir: string, store: KolkoStore;
const stamp = '2026-12-24_20-00-00';
const remote = 'gdrive:my backups';
const data = Buffer.from('contents');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kolko-backup-test-'));
  store = openKolkoStore(dir);
  writeFileSync(join(dir, 'clock.cjs'), `Date.prototype.toISOString = () => '2026-12-24T20:00:00.000Z'`);
  writeFileSync(join(dir, 'rclone'), `#!${process.execPath}
const fs = require('node:fs');
const { join, dirname } = require('node:path');
const [command, ...args] = process.argv.slice(2);
const root = '${remote}/';
const path = name => name.startsWith(root) ? join('copies', name.slice(root.length)) : name;
const dest = path(args.at(-1));
fs.appendFileSync('calls', [command, ...args].join(' ') + '\\n');
if (command === 'copy' && args[0] === '--ignore-existing') {
  fs.mkdirSync(dest, {recursive: true});
  for (const id of fs.readdirSync(args[1])) {
    if (!fs.existsSync(join(dest, id))) fs.copyFileSync(join(args[1], id), join(dest, id));
  }
} else if (command === 'copyto' && args.length === 2) {
  if (process.env.RCLONE_IMMUTABLE !== 'true') process.exit(2);
  if (fs.existsSync('fail') && dest.endsWith('manifest.json')) process.exit(1);
  fs.mkdirSync(dirname(dest), {recursive: true});
  fs.copyFileSync(path(args[0]), dest);
} else if (command === 'lsf') {
  if (!fs.existsSync(dest)) {
    console.error('directory not found');
    process.exit(3);
  }
  for (const name of fs.readdirSync(dest)) {
    if (args[0] === '--dirs-only') console.log(name + '/');
    else if (args.slice(0,-1).join(' ') === '-R --files-only --max-depth 2') {
      for (const file of fs.readdirSync(join(dest, name))) console.log(name + '/' + file);
    } else process.exit(4);
  }
} else process.exit(4);
`, { mode: 0o700 });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

function cli(script: string, env: Record<string, string>, ...args: string[]) {
  const stdout = join(dir, 'stdout');
  const stderr = join(dir, 'stderr');
  const out = openSync(stdout, 'w');
  const err = openSync(stderr, 'w');
  try {
    const file = join(import.meta.dirname, '../../../scripts', script);
    const result = spawnSync(process.execPath, ['--require', './clock.cjs', file, '--', ...args], {
      cwd: dir, stdio: ['ignore', out, err],
      env: { INIT_CWD: dir, KOLKO_DATA_DIR: '.', TMPDIR: dir, PATH: dir, ...env },
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
  } finally { closeSync(out); closeSync(err); }
}

function ok(result: ReturnType<typeof cli>) {
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function attach(id: string) {
  return store.attachBlob(id, { data, name: 'file.txt', mime: 'text/plain' }).blob.id;
}

test('rapid SIGINT and SIGTERM preserve the dev shutdown backup', { timeout: 15_000 }, async () => {
  const copies = join(dir, 'copies');
  // Keep the server children alive without binding any ports.
  writeFileSync(join(dir, 'offline.mjs'), `
    if (process.argv[1]?.endsWith('/cli.ts') || process.argv[1]?.endsWith('/vite.js')) {
      await new Promise(() => setInterval(() => {}, 1000));
    }
  `);
  const dev = spawn(process.execPath, ['scripts/dev.mjs'], {
    cwd: join(import.meta.dirname, '../../..'),
    env: { KOLKO_DATA_DIR: dir, KOLKO_BACKUP_DIR: copies, TMPDIR: dir,
      NODE_OPTIONS: `--import="${join(dir, 'offline.mjs')}"` },
  });
  const closed = once(dev, 'close');
  try {
    await expect.poll(() => existsSync(join(dir, '.last-backup.json')), { timeout: 5000 }).toBe(true);
    const { id } = store.createEntity({ title: 'After startup' });
    dev.kill('SIGINT');
    dev.kill('SIGTERM');
    expect(await closed).toEqual([0, null]);

    const snapshots = join(copies, 'snapshots');
    const names = readdirSync(snapshots).sort();
    expect(names).toHaveLength(2);
    const latest = join(snapshots, names[1]!);
    expect(existsSync(join(latest, 'manifest.json'))).toBe(true);
    const db = new DatabaseSync(join(latest, 'kolko.db'), { readOnly: true });
    try {
      expect(db.prepare('SELECT title FROM entities WHERE id = ?').get(id)?.title).toBe('After startup');
    } finally { db.close(); }
  } finally { dev.kill(); }
});

describe.each(['local', 'remote'])('%s snapshots', mode => {
  const env: Record<string, string> = mode === 'local' ? { KOLKO_BACKUP_DIR: 'copies' }
    : { KOLKO_BACKUP_REMOTE: remote + '///', KOLKO_BACKUP_DIR: 'unused' };
  const backup = (...args: string[]) => cli('backup.mjs', env, ...args);
  const restore = (...args: string[]) => cli('restore.mjs', env, ...args);
  const copies = (...parts: string[]) => join(dir, 'copies', ...parts);
  const snapshot = (...parts: string[]) => copies('snapshots', stamp, ...parts);

  test('live WAL snapshot restores committed entities, links, text, search and referenced attachments', { timeout: 15_000 }, () => {
    const { id } = store.createEntity({ title: 'Project' });
    store.createEdge({ source_id: id, target_id: store.createEntity({ title: 'Child' }).id });
    store.updateEntityText(id, 'quartz');
    const blob = attach(id);
    writeFileSync(join(dir, 'blobs', 'orphan'), 'unused');
    const expected = store.listEntities();
    const writer = new DatabaseSync(join(dir, 'kolko.db'));
    try {
      writer.exec("BEGIN IMMEDIATE; UPDATE entities SET title = 'pending'");
      expect(existsSync(join(dir, 'kolko.db-wal'))).toBe(true);
      expect(ok(backup())).toContain('/snapshots/' + stamp);
    } finally { writer.close(); }

    expect(readdirSync(copies()).sort()).toEqual(['blobs', 'snapshots']);
    expect(readdirSync(copies('blobs'))).toEqual([blob]);
    expect(readdirSync(snapshot()).sort()).toEqual(['kolko.db', 'manifest.json']);
    const db = readFileSync(snapshot('kolko.db'));
    expect(JSON.parse(readFileSync(snapshot('manifest.json'), 'utf8'))).toEqual({
      version: 1, timestamp: stamp, db_size: db.length, db_sha256: createHash('sha256').update(db).digest('hex'),
      blobs: [{ id: blob, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
    });
    if (mode === 'remote') {
      expect(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')).toEqual([
        expect.stringMatching(/^copy --ignore-existing .*\/blobs gdrive:my backups\/blobs$/),
        expect.stringContaining(remote + '/snapshots/' + stamp + '/kolko.db'),
        expect.stringContaining(remote + '/snapshots/' + stamp + '/manifest.json'),
      ]);
    }
    mkdirSync(snapshot() + '-2');
    expect(ok(restore('--list'))).toBe(`${stamp}-2 incomplete\n${stamp} complete`);
    if (mode === 'remote') expect(readFileSync(join(dir, 'calls'), 'utf8').match(/^lsf /gm)).toHaveLength(2);
    expect(restore('--snapshot', stamp + '-2').stderr).toContain('incomplete');
    expect(ok(restore('--to', 'out'))).toContain(`${stamp} to ${join(dir, 'out')} (2 entities, 1 edges, 1 blobs)`);
    const restored = openKolkoStore(join(dir, 'out'));
    try {
      expect(restored.listEntities()).toEqual(expected);
      expect(restored.listEntities({ q: 'quartz' })).toEqual(store.listEntities({ q: 'quartz' }));
      expect(restored.getEntity(id)).toEqual(store.getEntity(id));
      expect(readFileSync(restored.getBlob(blob).path)).toEqual(data);
      expect(restored.updateEntityText(id, 'next', { expected_revision: 1 }).revision).toBe(2);
    } finally { restored.close(); }
  });

  test('skips unchanged and opened cards, deduplicates edits and preserves deleted files in history', { timeout: 15_000 }, () => {
    const { id } = store.createEntity({ title: 'A' });
    const blob = attach(id);
    ok(backup());
    const file = copies('blobs', blob);
    const before = statSync(file, { bigint: true });
    expect(ok(backup())).toBe('No changes since last backup; skipped.');
    store.updateEntity(id, { opened: true });
    expect(ok(backup())).toContain('skipped');
    expect(ok(backup('--if-configured'))).toBe('');
    expect(ok(backup('--force'))).toContain(stamp + '-2');
    store.updateEntityText(id, 'edit');
    expect(ok(backup())).toContain(stamp + '-3');
    expect(statSync(file, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
    store.deleteBlob(id);
    ok(backup());
    expect(readdirSync(copies('snapshots'))).toHaveLength(4);
    ok(restore('--snapshot', stamp));
    expect(readFileSync(join(dir, '.kolko-data', 'blobs', blob))).toEqual(data);
  });

  test('missing source attachment fails before publishing', { timeout: 15_000 }, () => {
    const blob = attach(store.createEntity({ title: 'A' }).id);
    rmSync(join(dir, 'blobs', blob));
    expect(backup().stderr).toContain(blob);
    expect(existsSync(copies())).toBe(false);
    expect(existsSync(join(dir, '.last-backup.json'))).toBe(false);
  });

  test('validation failures leave absent and existing targets untouched, force replaces only workspace files', { timeout: 15_000 }, () => {
    const blob = attach(store.createEntity({ title: 'A' }).id);
    ok(backup());
    const target = join(dir, 'out');
    const db = snapshot('kolko.db');
    const original = readFileSync(db);
    writeFileSync(db, 'broken');
    expect(restore('--to', target).stderr).toContain('SHA-256 mismatch');
    expect(existsSync(target)).toBe(false);
    writeFileSync(db, original);

    mkdirSync(join(target, 'blobs'), { recursive: true });
    const stale = ['kolko.db-wal', 'kolko.db-shm', '.last-backup.json', 'blobs/old'];
    for (const file of [...stale, 'kolko.db', 'keep']) writeFileSync(join(target, file), 'old');
    const file = copies('blobs', blob);
    rmSync(file);
    expect(restore('--to', target, '--force').status).toBe(1);
    writeFileSync(file, 'damaged!');
    expect(restore('--to', target, '--force').stderr).toContain('SHA-256 mismatch');
    writeFileSync(file, data);
    expect(restore('--to', target).stderr).toContain('--force');
    for (const name of [...stale, 'kolko.db']) expect(readFileSync(join(target, name), 'utf8')).toBe('old');
    ok(restore('--to', target, '--force'));
    for (const name of stale) expect(existsSync(join(target, name))).toBe(false);
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('old');
    expect(readFileSync(join(target, 'kolko.db'))).toEqual(original);
    expect(readFileSync(join(target, 'blobs', blob))).toEqual(data);
    expect(readdirSync(dir).filter(name => name.startsWith('kolko-'))).toEqual([]);
  });
});

test('restore rejects invalid manifests and foreign key failures even with a matching database hash', { timeout: 15_000 }, () => {
  const env = { KOLKO_BACKUP_DIR: 'copies' };
  const id = store.createEntity({ title: 'A' }).id;
  attach(id);
  ok(cli('backup.mjs', env));
  const folder = join(dir, 'copies', 'snapshots', stamp);
  const marker = join(folder, 'manifest.json');
  const manifest = JSON.parse(readFileSync(marker, 'utf8'));
  const reject = (patch: object, reason: string) => {
    writeFileSync(marker, JSON.stringify({ ...manifest, ...patch }));
    const result = cli('restore.mjs', env, '--to', 'out');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(existsSync(join(dir, 'out'))).toBe(false);
  };
  reject({ version: 2 }, 'Invalid snapshot manifest');
  reject({ db_size: 1 }, 'Size mismatch');
  reject({ blobs: [] }, 'Manifest missing blob');
  const file = join(folder, 'kolko.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare("INSERT INTO edges VALUES ('broken', ?, 'absent', 'contains', 1)").run(id);
  } finally { db.close(); }
  reject({ db_sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), db_size: statSync(file).size },
    'foreign_key_check failed');
});

test('corrupt local state is replaced after a fresh backup', { timeout: 15_000 }, () => {
  const backup = () => cli('backup.mjs', { KOLKO_BACKUP_DIR: 'copies' });
  writeFileSync(join(dir, '.last-backup.json'), '{');
  expect(ok(backup())).toContain('Backed up');
  expect(ok(backup())).toContain('skipped');
});

test('a remote without a snapshots directory is empty', { timeout: 15_000 }, () => {
  const restore = (...args: string[]) => cli('restore.mjs', { KOLKO_BACKUP_REMOTE: remote }, ...args);
  expect(restore('--list')).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(restore()).toMatchObject({ status: 1, stderr: 'No complete snapshot found.\n' });
});

test('failed remote commit leaves previous digest intact and retries', { timeout: 15_000 }, () => {
  const backup = () => cli('backup.mjs', { KOLKO_BACKUP_REMOTE: remote });
  ok(backup());
  const state = join(dir, '.last-backup.json');
  const previous = readFileSync(state);
  store.createEntity({ title: 'Changed' });
  writeFileSync(join(dir, 'fail'), '');
  expect(backup().status).toBe(1);
  expect(readFileSync(state)).toEqual(previous);
  expect(readdirSync(join(dir, 'copies', 'snapshots', stamp + '-2'))).toEqual(['kolko.db']);
  rmSync(join(dir, 'fail'));
  expect(ok(backup())).toContain('Backed up');
  expect(readFileSync(state)).not.toEqual(previous);
});

test('automatic backups skip unconfigured and sandbox sources silently, manual sandbox needs opt-in', { timeout: 15_000 }, () => {
  const silent = { status: 0, stdout: '', stderr: '' };
  expect(cli('backup.mjs', {}, '--if-configured')).toMatchObject(silent);
  openKolkoStore(join(dir, '.kolko-sandbox')).close();
  const backup = (...args: string[]) => cli('backup.mjs', { KOLKO_BACKUP_DIR: 'copies' }, '--dir', '.kolko-sandbox', ...args);
  expect(backup('--if-configured')).toMatchObject(silent);
  expect(backup().stderr).toContain('--allow-sandbox');
  expect(ok(backup('--allow-sandbox'))).toContain('Backed up');
});
