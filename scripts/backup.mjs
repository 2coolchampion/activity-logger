import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { base, checkBlobId, destination, fingerprint, options, rclone, remote } from './snapshot.mjs';

function contentDigest(db, blobs) {
  const hash = createHash('sha256');
  // Ignore page layout, search indexes and card opens. Encode Loro bytes losslessly.
  for (const sql of [
    'SELECT id, title, is_root, blob_id, blob_name, blob_mime, blob_size, created_at, updated_at FROM entities ORDER BY id',
    'SELECT id, source_id, target_id, relation, created_at FROM edges ORDER BY id',
    'SELECT entity_id, revision, updated_at, hex(loro_snapshot) AS loro_snapshot FROM entity_text ORDER BY entity_id',
  ]) {
    for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row));
  }
  return hash.update(JSON.stringify(blobs)).digest('hex');
}

function publish(path, write) {
  const temp = path + '.' + randomUUID();
  try {
    write(temp);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function readState(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return null; }
}

function reserveStamp(previous) {
  const now = new Date().toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
  if (remote) {
    if (previous?.destination !== destination || typeof previous.last_timestamp !== 'string' || !previous.last_timestamp.startsWith(now)) return now;
    return now + '-' + (Number(previous.last_timestamp.slice(now.length + 1) || 1) + 1);
  }
  mkdirSync(join(destination, 'snapshots'), { recursive: true });
  for (let i = 1; ; i++) {
    const stamp = i === 1 ? now : now + '-' + i;
    try {
      mkdirSync(join(destination, 'snapshots', stamp));
      return stamp;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

export async function runBackup({ dir, ifConfigured, allowSandbox, force } = {}) {
  if (ifConfigured && !destination) return;
  const source = resolve(base, dir ?? process.env.KOLKO_DATA_DIR ?? '.kolko-data');
  if (basename(source) === '.kolko-sandbox' && !allowSandbox) {
    if (ifConfigured) return;
    throw new Error('Refusing to back up .kolko-sandbox without --allow-sandbox');
  }
  const database = join(source, 'kolko.db');
  if (!existsSync(database)) {
    if (!ifConfigured) console.log('No kolko.db to back up.');
    return;
  }
  if (!destination) throw new Error('Set KOLKO_BACKUP_REMOTE or KOLKO_BACKUP_DIR.');

  const { DatabaseSync } = await import('node:sqlite');
  const staging = mkdtempSync(join(tmpdir(), 'kolko-backup-'));
  try {
    const stagedDb = join(staging, 'kolko.db');
    const db = new DatabaseSync(database);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.prepare('VACUUM INTO ?').run(stagedDb);
    } finally { db.close(); }

    const files = join(staging, 'blobs');
    mkdirSync(files);
    const blobs = [];
    let digest;
    const snapshot = new DatabaseSync(stagedDb, { readOnly: true });
    try {
      for (const { blob_id: id } of snapshot.prepare(
        'SELECT DISTINCT blob_id FROM entities WHERE blob_id IS NOT NULL ORDER BY blob_id'
      ).iterate()) {
        checkBlobId(id);
        const file = join(files, id);
        copyFileSync(join(source, 'blobs', id), file);
        blobs.push({ id, ...await fingerprint(file) });
      }
      digest = contentDigest(snapshot, blobs);
    } finally { snapshot.close(); }

    const state = join(source, '.last-backup.json');
    const previous = readState(state);
    if (!force && previous?.destination === destination && previous.digest === digest) {
      if (!ifConfigured) console.log('No changes since last backup; skipped.');
      return;
    }

    const { size, sha256 } = await fingerprint(stagedDb);
    const timestamp = reserveStamp(previous);
    const target = destination + '/snapshots/' + timestamp;
    const manifest = join(staging, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ version: 1, timestamp, db_sha256: sha256, db_size: size, blobs }));
    if (remote) {
      if (blobs.length) rclone(['copy', '--ignore-existing', files, destination + '/blobs']);
      rclone(['copyto', stagedDb, target + '/kolko.db']);
      rclone(['copyto', manifest, target + '/manifest.json']);
    } else {
      mkdirSync(join(destination, 'blobs'), { recursive: true });
      for (const { id } of blobs) {
        const path = join(destination, 'blobs', id);
        if (!existsSync(path)) publish(path, temp => copyFileSync(join(files, id), temp));
      }
      copyFileSync(stagedDb, join(target, 'kolko.db'));
      publish(join(target, 'manifest.json'), temp => copyFileSync(manifest, temp));
    }
    publish(state, temp => writeFileSync(temp, JSON.stringify({ destination, digest, last_timestamp: timestamp })));
    console.log('Backed up to ' + target);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

if (import.meta.main) {
  try {
    const args = options({
      dir: { type: 'string' }, 'if-configured': { type: 'boolean' }, 'allow-sandbox': { type: 'boolean' },
    });
    await runBackup({ dir: args.dir, ifConfigured: args['if-configured'], allowSandbox: args['allow-sandbox'], force: args.force });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
