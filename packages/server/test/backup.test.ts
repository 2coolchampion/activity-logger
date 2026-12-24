import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openKolkoStore, type KolkoStore } from '../src/store.ts';

let dir: string, store: KolkoStore;
const timestamp = /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kolko-backup-test-'));
  store = openKolkoStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

function backup(env: Record<string, string>, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../../../scripts/backup.mjs'), ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { INIT_CWD: dir, KOLKO_DATA_DIR: '.', TMPDIR: dir, ...env },
  });
}

test('live backup includes committed WAL edits and attachments and excludes pending edits', () => {
  const { id } = store.createEntity({ title: 'Project' });
  store.updateEntityText(id, 'quartz');
  const data = Buffer.from('contents');
  const { blob } = store.attachBlob(id, { data, name: 'file.txt', mime: 'text/plain' });
  const expected = store.listEntities();
  const writer = new DatabaseSync(join(dir, 'kolko.db'));
  try {
    writer.exec("BEGIN IMMEDIATE; UPDATE entities SET title = 'pending'");
    expect(existsSync(join(dir, 'kolko.db-wal'))).toBe(true);
    const result = backup({ KOLKO_BACKUP_DIR: 'copies' });
    expect(result.status, result.stderr).toBe(0);
  } finally { writer.close(); }

  const copies = join(dir, 'copies');
  const [stamp] = readdirSync(copies);
  expect(stamp).toMatch(timestamp);
  const restored = openKolkoStore(join(copies, stamp!));
  try {
    expect(restored.listEntities()).toEqual(expected);
    expect(restored.listEntities({ q: 'quartz' })).toEqual(expected);
    expect(readFileSync(restored.getBlob(blob.id).path)).toEqual(data);
    expect(restored.updateEntityText(id, 'next', { expected_revision: 1 }).revision).toBe(2);
  } finally { restored.close(); }
});

test('unconfigured automatic backups are silent', () => {
  expect(backup({}, '--if-configured')).toMatchObject({ status: 0, stdout: '', stderr: '' });
});

test('remote backup passes a staged database and timestamp to rclone copy', () => {
  writeFileSync(join(dir, 'rclone'), `#!/bin/sh
test -f "$2/kolko.db" || exit 1
printf '%s\\n' "$@" > "$INIT_CWD/args"
`, { mode: 0o700 });
  const remote = 'gdrive:my backups';
  const result = backup({ PATH: dir, KOLKO_BACKUP_REMOTE: remote });
  expect(result.status, result.stderr).toBe(0);
  const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
  const stamp = args[2]!.split('/').at(-1);
  expect(stamp).toMatch(timestamp);
  expect(args).toEqual(['copy', args[1], remote + '/' + stamp]);
  expect(existsSync(args[1]!)).toBe(false);
});
