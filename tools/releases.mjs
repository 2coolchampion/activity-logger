import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { check, fingerprint, hash, isHash, verify } from './skill-bundle.mjs';

const directory = { mode: 0o700 };
const exclusive = { mode: 0o600, flag: 'wx', flush: true };
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false });

// Hold a local POSIX file lock across Worker calls. SQLite releases it
// even on abrupt process exit. The lock database stores no application data.
export function lockState(state) {
  const path = join(state, 'lock.sqlite');
  const info = stat(path);
  if (info) check(info.isFile() && info.nlink === 1);
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function regular(path, maxSize) {
  const info = fs.lstatSync(path);
  check(info.isFile() && info.nlink === 1 && info.size <= maxSize && !(info.mode & 0o177));
  return fs.readFileSync(path);
}

function syncDir(path) {
  const fd = fs.openSync(path, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readTree(path, files = new Map(), prefix = '', depth = 0) {
  const info = fs.lstatSync(path);
  check(info.isDirectory() && !(info.mode & 0o077) && depth < 8);
  let count = 0;
  const dir = fs.opendirSync(path);
  try {
    for (let entry; (entry = dir.readSync());) {
      check(++count <= 65 && files.size < 65);
      const child = join(path, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) readTree(child, files, name + '/', depth + 1);
      else files.set(name, regular(child, 256 * 1024));
    }
  } finally {
    dir.closeSync();
  }
  check(count > 0);
  return files;
}

export function audit(state, operation, verb, outcome) {
  const path = join(state, 'audit.jsonl');
  const info = stat(path);
  if (info) check(info.isFile() && info.nlink === 1 && !(info.mode & 0o077));
  const row = { at: new Date().toISOString(), operation, verb, outcome };
  fs.appendFileSync(path, JSON.stringify(row) + '\n', { mode: 0o600, flush: true });
}

function releasePath(config, ref) {
  check(typeof ref.id === 'string' && /^[0-9a-f-]{36}$/.test(ref.id) && isHash(ref.hash));
  return join(config.state, ref.id);
}

export function load(config, ref) {
  const path = releasePath(config, ref);
  check(fs.lstatSync(path).isDirectory());
  const raw = regular(join(path, 'receipt.json'), 256 * 1024);
  check(hash(raw) === ref.hash);
  const receipt = JSON.parse(raw);
  check(
    receipt.id === ref.id &&
      receipt.binding === config.binding &&
      isHash(receipt.lineage) &&
      isHash(receipt.source_revision) &&
      typeof receipt.operation_id === 'string',
  );
  const files = readTree(join(path, 'tree'));
  verify(receipt.manifest, receipt.digest, files);
  return { ...receipt, files };
}

export function stage(config, bundle, previous, operation_id) {
  const id = randomUUID();
  const { digest, manifest, source_revision, lineage, files } = bundle;
  const receipt = JSON.stringify({
    id,
    operation_id,
    binding: config.binding,
    previous,
    digest,
    manifest,
    source_revision,
    lineage,
  });
  const ref = { id, hash: hash(receipt) };
  const path = releasePath(config, ref);
  fs.mkdirSync(path, directory);
  const tree = join(path, 'tree');
  fs.mkdirSync(tree, directory);
  const folders = new Set([tree]);
  for (const [name, bytes] of files) {
    const parts = name.split('/');
    const leaf = parts.pop();
    let parent = tree;
    for (const part of parts) {
      parent = join(parent, part);
      if (!folders.has(parent)) fs.mkdirSync(parent, directory);
      folders.add(parent);
    }
    fs.writeFileSync(join(parent, leaf), bytes, exclusive);
  }
  for (const folder of [...folders].reverse()) syncDir(folder);
  fs.writeFileSync(join(path, 'receipt.json'), receipt, exclusive);
  syncDir(path);
  load(config, ref);
  return ref;
}

function writeHead(config, current, pending = null) {
  const temp = join(config.state, randomUUID());
  const record = { binding: config.binding, current, pending };
  fs.writeFileSync(temp, JSON.stringify({ record, checksum: fingerprint(record) }), exclusive);
  fs.renameSync(temp, join(config.state, 'head.json'));
  syncDir(config.state);
}

function pointer(config) {
  const link = join(config.root, 'current');
  return stat(link) ? fs.readlinkSync(link) : null;
}

const target = (config, ref) => (ref ? join(releasePath(config, ref), 'tree') : null);

// The pointer rename is the commit point. After interruption, only accept
// either endpoint of the recorded switch. Never resume a pending dispatch.
export function head(config) {
  const path = join(config.state, 'head.json');
  const active = pointer(config);
  if (!stat(path)) {
    check(active === null);
    return { current: null, pending: null, committed: false };
  }
  const { record, checksum } = JSON.parse(regular(path, 8192));
  check(checksum === fingerprint(record) && record.binding === config.binding);
  const { current, pending } = record;
  const committed = !!pending && active === target(config, pending.next);
  check(committed || active === target(config, current));
  return { current, pending, committed };
}

export async function reconcile(config, report, recovering = true) {
  const snapshot = head(config);
  const { current, pending, committed } = snapshot;
  if (!pending) return current;
  const { next, request } = pending;
  const ref = committed ? next : current;
  if (ref) load(config, ref);
  const run = await report(request, committed ? 'success' : 'failure');
  if (committed || pending.run_id) check(run === pending.run_id);
  check(fingerprint(snapshot) === fingerprint(head(config)));
  if (ref) load(config, ref);
  if (!committed) discard(config, next);
  audit(
    config.state,
    request.operation_id,
    request.verb,
    recovering ? (committed ? 'recovered-commit' : 'recovered-abort') : committed ? 'committed' : 'aborted',
  );
  writeHead(config, ref);
  return ref;
}

export function discard(config, next) {
  check(pointer(config) !== target(config, next));
  const path = releasePath(config, next);
  if (!stat(path)) return;
  check(fs.lstatSync(path).isDirectory());
  const receipt = regular(join(path, 'receipt.json'), 256 * 1024);
  check(hash(receipt) === next.hash && JSON.parse(receipt).id === next.id);
  fs.rmSync(path, { recursive: true });
}

export function prepare(config, current, next, request, run_id) {
  writeHead(config, current, { next, request, run_id });
}

export function activate(config, current, next) {
  const temp = join(config.root, '.switch-' + next.id);
  if (!current) {
    fs.symlinkSync(target(config, next), join(config.root, 'current'));
  } else {
    fs.symlinkSync(target(config, next), temp);
    try {
      check(pointer(config) === target(config, current));
      fs.renameSync(temp, join(config.root, 'current'));
    } catch (error) {
      fs.unlinkSync(temp);
      throw error;
    }
  }
  syncDir(config.root);
}
