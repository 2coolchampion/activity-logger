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
  const traits = { fileType: 'ts', build: { flags: ['watch'], enabled: true } };
  const a = store.createEntity({ title: 'Graph', traits, is_root: true, updated_at: 1 });
  const b = store.createEntity({ title: 'Assets', is_root: true, updated_at: 2 });
  const c = store.createEntity({ title: '', updated_at: 3 });
  expect(store.getEntity(a.id)).toMatchObject({ traits, children: [], backlinks: [], revision: 0 });
  const opened = store.updateEntity(a.id, { opened: true });
  expect(opened.updated_at).toBe(1);
  expect(store.listEntities()).toEqual([c, b, opened]);
  expect(store.listEntities({ recent: true, roots: true, limit: 1 })).toEqual([opened]);
  expect(store.updateEntity(a.id, { title: 'New', traits: { folder: 'src' }, is_root: false }))
    .toMatchObject({ title: 'New', traits: { folder: 'src' }, is_root: false });
  expect(store.getEntity(a.id)?.traits).toEqual({ folder: 'src' });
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

test('literal prefix search follows changes to title, traits and text', () => {
  const a = store.createEntity({ title: 'foo-bar', plain_text: 'café unclosed bad AND OR NOT',
    traits: { fileType: 'ts', customKey: 'sapphire' }, is_root: true });
  const search = (q: string) => store.listEntities({ q }).map(x => x.id);
  for (const q of ['foo-bar', 'fileType: ts', 'customKey', 'sapph', '"unclosed', '(bad)', 'AND OR NOT', 'café*']) {
    expect(search(q)).toEqual([a.id]);
  }
  for (const q of ['*:"(-)', 'NEAR()', '_']) expect(search(q)).toEqual([]);
  store.updateEntity(a.id, { title: 'document', traits: { language: 'Clojure' } });
  store.updateEntityText(a.id, 'updated');
  for (const q of ['foo', 'café', 'ts']) expect(search(q)).toEqual([]);
  expect(search('document Clojure updated')).toEqual([a.id]);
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

test('demo seed is idempotent and resets all files, links and edits through the CLI', () => {
  expect(seedStore(store)).toMatchObject({ skipped: false, edgeCount: 7 });
  const items = store.listEntities();
  expect(store.listEntities({ roots: true }).length).toBeGreaterThanOrEqual(3);
  expect(items.some(x => store.getBacklinks(x.id).length > 1)).toBe(true);
  expect(items.some(x => x.traits.fileType === 'ts' && x.plain_text.includes('export'))).toBe(true);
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
