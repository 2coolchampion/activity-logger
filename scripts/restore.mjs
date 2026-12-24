import { closeSync, openSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { base, checkBlobId, destination, fingerprint, options, rclone, remote } from './snapshot.mjs';

function snapshots(staging) {
  const root = destination + '/snapshots';
  let names, complete;
  if (remote) {
    const listing = join(staging, 'listing');
    function list(...args) {
      const fd = openSync(listing, 'w');
      try { if (!rclone(['lsf', ...args, root], fd)) return null; }
      finally { closeSync(fd); }
      return readFileSync(listing, 'utf8').split(/\r?\n/).filter(Boolean);
    }
    const dirs = list('--dirs-only');
    if (!dirs?.length) return [];
    names = dirs.map(name => name.replace(/\/$/, ''));
    const paths = list('-R', '--files-only', '--max-depth', '2');
    if (!paths) return [];
    const files = new Set(paths);
    complete = name => files.has(name + '/manifest.json');
  } else {
    if (!existsSync(root)) return [];
    names = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
    complete = name => existsSync(join(root, name, 'manifest.json'));
  }
  return names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(name => ({ name, complete: complete(name) }));
}

function fetchFile(path, file) {
  if (remote) rclone(['copyto', destination + '/' + path, file]);
  else copyFileSync(join(destination, path), file);
}

async function verify(file, sha256, size) {
  const actual = await fingerprint(file);
  if (actual.sha256 !== sha256) throw new Error('SHA-256 mismatch for ' + file);
  if (size !== undefined && actual.size !== size) throw new Error('Size mismatch for ' + file);
}

async function validate(staging, name) {
  const prefix = 'snapshots/' + name + '/';
  const manifest = join(staging, 'manifest.json');
  fetchFile(prefix + 'manifest.json', manifest);
  const data = JSON.parse(readFileSync(manifest, 'utf8'));
  const hash = /^[a-f0-9]{64}$/;
  if (data?.version !== 1 || !hash.test(data.db_sha256) || !Array.isArray(data.blobs)) {
    throw new Error('Invalid snapshot manifest');
  }
  const blobs = new Map();
  for (const blob of data.blobs) {
    checkBlobId(blob?.id);
    if (blobs.has(blob.id) || !Number.isSafeInteger(blob.size) || blob.size < 0 || !hash.test(blob.sha256)) {
      throw new Error('Invalid manifest entry for ' + blob.id);
    }
    blobs.set(blob.id, blob);
  }

  const file = join(staging, 'kolko.db');
  fetchFile(prefix + 'kolko.db', file);
  await verify(file, data.db_sha256, data.db_size);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  let counts, refs;
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('SQLite integrity_check failed');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite foreign_key_check failed');
    counts = db.prepare('SELECT (SELECT count(*) FROM entities) AS entities, (SELECT count(*) FROM edges) AS edges').get();
    refs = db.prepare('SELECT DISTINCT blob_id, blob_size FROM entities WHERE blob_id IS NOT NULL ORDER BY blob_id').all();
  } finally { db.close(); }

  mkdirSync(join(staging, 'blobs'));
  for (const { blob_id: id, blob_size: size } of refs) {
    const blob = blobs.get(id);
    if (!blob) throw new Error('Manifest missing blob ' + id);
    if (blob.size !== size) throw new Error('Database size mismatch for blob ' + id);
    const path = join(staging, 'blobs', id);
    fetchFile('blobs/' + id, path);
    await verify(path, blob.sha256, blob.size);
  }
  return `${counts.entities} entities, ${counts.edges} edges, ${refs.length} blobs`;
}

function checkTarget(target, force) {
  if (!force && existsSync(target) && readdirSync(target).length) {
    throw new Error('Target is not empty. Use --force to replace workspace data in ' + target);
  }
}

function install(staging, target, force) {
  checkTarget(target, force);
  mkdirSync(target, { recursive: true });
  // Finish cross-volume copies before replacing any existing workspace files.
  const incoming = mkdtempSync(join(target, '.restore-'));
  try {
    copyFileSync(join(staging, 'kolko.db'), join(incoming, 'kolko.db'));
    cpSync(join(staging, 'blobs'), join(incoming, 'blobs'), { recursive: true });
    if (force) {
      for (const path of ['kolko.db-wal', 'kolko.db-shm', 'kolko.db-journal', '.last-backup.json', 'blobs']) {
        rmSync(join(target, path), { recursive: true, force: true });
      }
    }
    for (const path of ['kolko.db', 'blobs']) renameSync(join(incoming, path), join(target, path));
  } finally { rmSync(incoming, { recursive: true, force: true }); }
}

async function restore({ list, snapshot, to, force }) {
  if (!destination) throw new Error('Set KOLKO_BACKUP_REMOTE or KOLKO_BACKUP_DIR.');
  const staging = mkdtempSync(join(tmpdir(), 'kolko-restore-'));
  try {
    const available = snapshots(staging);
    if (list) {
      for (const item of available) console.log(item.name, item.complete ? 'complete' : 'incomplete');
      return;
    }
    const item = available.find(entry => snapshot === undefined ? entry.complete : entry.name === snapshot);
    if (!item?.complete) throw new Error(snapshot ? 'Missing or incomplete snapshot: ' + snapshot : 'No complete snapshot found.');
    const target = resolve(base, to ?? '.kolko-data');
    checkTarget(target, force);
    const summary = await validate(staging, item.name);
    install(staging, target, force);
    console.log(`Restored ${item.name} to ${target} (${summary})`);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

try {
  await restore(options({ list: { type: 'boolean' }, snapshot: { type: 'string' }, to: { type: 'string' } }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
