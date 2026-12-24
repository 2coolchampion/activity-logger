import { execFileSync } from 'node:child_process';
import { seedStore } from '../src/seed.ts';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openKolkoStore, type KolkoStore } from '../src/store.ts';

let dir: string, store: KolkoStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kolko-'));
  store = openKolkoStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

test('opening changes recent order independently of edits and root membership', () => {
  const a = store.createEntity({ title: 'Graph', is_root: true, updated_at: 1 });
  const b = store.createEntity({ title: 'Assets', is_root: true, updated_at: 2 });
  const c = store.createEntity({ title: '', updated_at: 3 });
  expect(store.getEntity(a.id)).toMatchObject({ children: [], backlinks: [], revision: 0 });
  const opened = store.updateEntity(a.id, { opened: true });
  expect(opened.updated_at).toBe(1);
  expect(store.listEntities()).toEqual([c, b, opened]);
  expect(store.listEntities({ recent: true, roots: true, limit: 1 })).toEqual([opened]);
  expect(store.updateEntity(a.id, { title: 'New', is_root: false }))
    .toMatchObject({ title: 'New', is_root: false });
  expect(store.listEntities({ roots: true })).toEqual([b]);
  store.deleteEntity(a.id);
  expect(store.getEntity(a.id)).toBeNull();
  expect(() => store.updateEntity(a.id, {})).toThrowError(expect.objectContaining({ status: 404 }));
});

test('multiple parents, directed relations, cycle checks and cascading deletes', () => {
  for (const id of ['a', 'b', 'c']) store.createEntity({ id, title: id, updated_at: 1 });
  const link = (source_id: string, target_id: string, relation?: string) =>
    store.createEdge({ source_id, target_id, relation });
  link('b', 'c');
  const edge = link('a', 'c');
  link('a', 'b');
  const conflict = expect.objectContaining({ status: 409 });
  expect(() => link('c', 'a')).toThrowError(conflict);
  expect(() => link('a', 'a', 'related')).toThrowError(conflict);
  expect(() => link('a', 'c')).toThrowError(conflict);
  expect(() => link('a', 'missing')).toThrowError(expect.objectContaining({ status: 404 }));
  const ref = link('c', 'a', 'related');
  expect(store.getChildren('a').map(x => x.entity.id)).toEqual(['b', 'c']);
  expect(store.getEntity('c')?.backlinks).toMatchObject([
    { edge_id: edge.id, relation: 'contains', entity: { id: 'a' } }, { entity: { id: 'b' } },
  ]);
  store.deleteEdge(ref.id);
  store.deleteEntity('a');
  expect(store.getBacklinks('c').map(x => x.entity.id)).toEqual(['b']);
  expect(() => store.deleteEdge(edge.id)).toThrowError(expect.objectContaining({ status: 404 }));
});

test('reopens the Loro snapshot and edits complete Unicode characters with revision checks', () => {
  const { id } = store.createEntity({ title: 'Unicode', plain_text: 'a😀z', updated_at: 5 });
  expect(store.updateEntityText(id, 'a😀z')).toEqual({ entity_id: id, plain_text: 'a😀z', revision: 0, updated_at: 5 });
  const first = store.updateEntityText(id, 'a😁z', { expected_revision: 0 });
  expect(first).toMatchObject({ revision: 1, plain_text: 'a😁z' });
  store.close();
  store = openKolkoStore(dir);
  expect(store.getEntity(id)).toMatchObject({ revision: 1, plain_text: 'a😁z', updated_at: first.updated_at });
  expect(() => store.updateEntityText(id, 'stale', { expected_revision: 0 }))
    .toThrowError(expect.objectContaining({ status: 409 }));
  for (const text of ['\ud800', 'a\0b']) {
    expect(() => store.updateEntityText(id, text)).toThrowError(expect.objectContaining({ status: 400 }));
  }
  expect(store.updateEntityText(id, 'a🨁z')).toMatchObject({ revision: 2, plain_text: 'a🨁z' });
  expect(store.updateEntityText(id, '')).toMatchObject({ revision: 3, plain_text: '' });
  expect(store.updateEntityText(id, '東京🌱')).toMatchObject({ revision: 4, plain_text: '東京🌱' });
});

test('renaming the old text table preserves snapshots, revisions and search', () => {
  const { id } = store.createEntity({ title: 'Existing' });
  store.updateEntityText(id, 'quartz');
  store.close();
  const db = new DatabaseSync(join(dir, 'kolko.db'));
  db.exec('ALTER TABLE entity_text RENAME TO text_streams');
  db.close();

  store = openKolkoStore(dir);
  expect(store.listEntities({ q: 'quartz' })).toMatchObject([{ id, plain_text: 'quartz', revision: 1 }]);
  expect(store.updateEntityText(id, 'quartzite', { expected_revision: 1 })).toMatchObject({
    plain_text: 'quartzite', revision: 2,
  });
  expect(store.listEntities({ q: 'quartzite' })).toMatchObject([{ id }]);
});

test('literal prefix search follows changes to title and text', () => {
  const a = store.createEntity({ title: 'foo-bar', plain_text: 'café unclosed bad AND OR NOT', is_root: true });
  const search = (q: string) => store.listEntities({ q }).map(x => x.id);
  for (const q of ['foo-bar', 'foo: bar', '"unclosed', '(bad)', 'AND OR NOT', 'café*']) {
    expect(search(q)).toEqual([a.id]);
  }
  for (const q of ['*:"(-)', 'NEAR()', '_']) expect(search(q)).toEqual([]);
  store.updateEntity(a.id, { title: 'document' });
  store.updateEntityText(a.id, 'updated');
  for (const q of ['foo', 'café']) expect(search(q)).toEqual([]);
  expect(search('document updated')).toEqual([a.id]);
  store.createEntity({ title: 'document' });
  expect(store.listEntities({ q: 'doc', recent: true, roots: true, limit: 1 })[0]?.id).toBe(a.id);
  store.deleteEntity(a.id);
  store.createEntity({ id: a.id, title: 'replacement' });
  expect(search('updated')).toEqual([]);
});

test('missing files and failed attachments leave the entity usable', () => {
  const { id } = store.createEntity({ title: 'Preview' });
  const input = { name: '../\0', mime: 'bogus', data: new Uint8Array([0, 255]) };
  const missing = expect.objectContaining({ status: 404 });
  expect(() => store.attachBlob('missing', input)).toThrowError(missing);
  const { blob } = store.attachBlob(id, input);
  expect(blob).toMatchObject({ name: 'attachment', mime: 'application/octet-stream', size: 2 });
  expect(store.getEntity(id)?.blob).toEqual(blob);
  rmSync(store.getBlob(blob.id).path);
  expect(() => store.getBlob(blob.id)).toThrowError(missing);
  store.deleteBlob(id);
  expect(store.getEntity(id)?.blob).toBeNull();
});

test('demo seed is idempotent and resets all files, links and edits through the CLI', { timeout: 15_000 }, () => {
  expect(seedStore(store)).toMatchObject({ skipped: false, edgeCount: 7 });
  const items = store.listEntities();
  expect(store.listEntities({ roots: true }).length).toBeGreaterThanOrEqual(3);
  expect(items.some(x => store.getBacklinks(x.id).length > 1)).toBe(true);
  expect(items.some(x => x.title.endsWith('.ts') && x.plain_text.includes('export'))).toBe(true);
  const png = items.find(x => x.blob)?.blob!;
  expect(readFileSync(store.getBlob(png.id).path).subarray(1, 4).toString()).toBe('PNG');
  expect(seedStore(store).skipped).toBe(true);
  expect(store.listEntities()).toEqual(items);
  const { id } = store.createEntity({ title: 'sentinel' });
  const seed = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, '../src/seed.ts'), ...args], {
    cwd: dir, env: { ...process.env, INIT_CWD: join(dir, 'repo'), KOLKO_DATA_DIR: dir }, stdio: 'ignore',
  });
  seed();
  expect(store.getEntity(id)).toBeTruthy();
  seed('--dir', dir, '--reset');
  expect(store.getEntity(id)).toBeNull();
  expect(store.listEntities()).toHaveLength(items.length);
  expect(readdirSync(join(dir, 'blobs'))).toEqual([store.listEntities().find(x => x.blob)?.blob?.id]);
  seed('--dir', './my-data');
  expect(readdirSync(join(dir, 'repo', 'my-data'))).toContain('kolko.db');
});

test('legacy traits migration preserves the graph, documents, files and search', () => {
  seedStore(store);
  store.updateEntityText('theme', 'quartz');
  const items = store.listEntities();
  const details = items.map(item => store.getEntity(item.id));
  const blob = store.getEntity('swatch')!.blob!;
  const bytes = readFileSync(store.getBlob(blob.id).path);
  store.close();

  const path = join(dir, 'kolko.db');
  const legacy = new DatabaseSync(path);
  const documents = 'SELECT * FROM entity_text ORDER BY entity_id';
  const before = legacy.prepare(documents).all();
  legacy.exec(`
    ALTER TABLE entities ADD COLUMN traits TEXT NOT NULL DEFAULT '{"key":"obsolete"}';
    DROP TABLE entities_fts;
    CREATE VIRTUAL TABLE entities_fts USING fts5(entity_id UNINDEXED, title, plain_text, traits);
    INSERT INTO entities_fts SELECT id, title, plain_text, traits FROM entities JOIN entity_text ON id = entity_id;
  `);
  legacy.close();

  store = openKolkoStore(dir);
  expect(store.listEntities()).toEqual(items);
  expect(items.map(item => store.getEntity(item.id))).toEqual(details);
  expect(readFileSync(store.getBlob(blob.id).path)).toEqual(bytes);
  expect(store.listEntities({ q: 'theme quartz' })).toMatchObject([{ id: 'theme', revision: 1 }]);
  expect(store.listEntities({ q: 'obsolete' })).toEqual([]);
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare(documents).all()).toEqual(before);
    for (const table of ['entities', 'entities_fts']) {
      expect(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)).not.toContain('traits');
    }
  } finally { db.close(); }
  expect(store.updateEntityText('theme', 'next', { expected_revision: 1 }).revision).toBe(2);
});

test('seed defaults to the sandbox and refuses personal data before opening it', { timeout: 15_000 }, () => {
  const script = join(import.meta.dirname, '../src/seed.ts');
  const seed = (...args: string[]) => execFileSync(process.execPath, [script, ...args], {
    env: { INIT_CWD: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  seed();
  expect(readdirSync(join(dir, '.kolko-sandbox'))).toContain('kolko.db');
  expect(() => seed('--dir', 'sub/../.kolko-data', '--reset')).toThrow(/--allow-personal/);
  expect(() => seed('--dir', 'nested/.kolko-data', '--reset')).toThrow(/--allow-personal/);
  expect(readdirSync(dir)).not.toContain('.kolko-data');
  seed('--dir', '.kolko-data', '--allow-personal');
  expect(readdirSync(join(dir, '.kolko-data'))).toContain('kolko.db');
});
