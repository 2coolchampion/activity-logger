import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { TextDocument, wouldCreateCycle } from '@kolko/core';
import type { BlobMetadata, GraphEdge, GraphEntity, GraphEntityDetail, LinkedGraphEntity } from '@kolko/core';

export class StoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type KolkoStore = ReturnType<typeof openKolkoStore>;
export type CreateEntity = Pick<GraphEntity, 'title'> & Partial<Omit<GraphEntity, 'title' | 'blob' | 'revision'>>;
export type EntityPatch = Partial<Pick<GraphEntity, 'title' | 'traits' | 'is_root' | 'last_opened_at'>> & { opened?: boolean };
type CreateEdge = Pick<GraphEdge, 'source_id' | 'target_id'> & Partial<Pick<GraphEdge, 'id' | 'relation' | 'created_at'>>;
export interface ListOptions { recent?: boolean; roots?: boolean; q?: string; limit?: number }

function check(valid: boolean, field: string) {
  if (!valid) throw new StoreError(400, 'invalid_input', 'Invalid ' + field);
}

function missing(): never {
  throw new StoreError(404, 'not_found', 'Not found');
}

function conflict(message: string): never {
  throw new StoreError(409, 'conflict', message);
}

function validString(value: string) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
}

function nonempty(value: string) {
  return validString(value) && value.trim().length > 0;
}

function serializeTraits(value: unknown) {
  check(value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'traits');
  try {
    return JSON.stringify(value);
  } catch {
    throw new StoreError(400, 'invalid_input', 'Invalid traits');
  }
}

type Row = Record<string, SQLOutputValue>;

function editText(next: string, snapshot?: Uint8Array) {
  const doc = new TextDocument(snapshot);
  try {
    const prev = doc.text;
    if (snapshot && prev === next) return;
    if (prev !== next) {
      let start = 0, end = prev.length, stop = next.length;
      while (start < end && start < stop && prev[start] === next[start]) start++;
      // Shared UTF-16 code units can be half of two different characters.
      if (/[\uDC00-\uDFFF]/.test(prev.charAt(start))) start--;
      while (end > start && stop > start && prev[end - 1] === next[stop - 1]) {
        end--;
        stop--;
      }
      if (/[\uDC00-\uDFFF]/.test(prev.charAt(end))) {
        end++;
        stop++;
      }
      doc.replace(start, end, next.slice(start, stop));
    }
    return { snapshot: doc.exportSnapshot(), plain_text: doc.text };
  } finally { doc.dispose(); }
}

function blob(row: Row): BlobMetadata {
  return { id: String(row.blob_id), name: String(row.blob_name), mime: String(row.blob_mime), size: Number(row.blob_size) };
}

function entity(row: Row): GraphEntity {
  return {
    id: String(row.id), title: String(row.title), traits: JSON.parse(String(row.traits)),
    is_root: Boolean(row.is_root), blob: row.blob_id ? blob(row) : null,
    plain_text: String(row.plain_text), revision: Number(row.revision),
    created_at: Number(row.created_at), updated_at: Number(row.updated_at),
    last_opened_at: row.last_opened_at === null ? null : Number(row.last_opened_at),
  };
}

const columns = 'e.*, t.plain_text, t.revision';
const tables = 'entities e JOIN entity_text t ON e.id = t.entity_id';
const edited = 'e.updated_at DESC, e.id ASC';

export function openKolkoStore(dataDir: string) {
  const blobsDir = resolve(dataDir, 'blobs');
  mkdirSync(blobsDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'kolko.db'));
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'text_streams'").get()) {
    db.exec('ALTER TABLE text_streams RENAME TO entity_text');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, traits TEXT NOT NULL DEFAULT '{}',
      is_root INTEGER NOT NULL DEFAULT 0, blob_id TEXT, blob_name TEXT, blob_mime TEXT, blob_size INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_opened_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS entities_root ON entities(is_root);
    CREATE INDEX IF NOT EXISTS entities_updated ON entities(updated_at);
    CREATE INDEX IF NOT EXISTS entities_opened ON entities(last_opened_at);
    CREATE INDEX IF NOT EXISTS entities_blob ON entities(blob_id);
    CREATE TABLE IF NOT EXISTS edges (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      relation TEXT NOT NULL DEFAULT 'contains', created_at INTEGER NOT NULL,
      UNIQUE(source_id, target_id, relation)
    );
    CREATE INDEX IF NOT EXISTS edges_source ON edges(source_id, relation);
    CREATE INDEX IF NOT EXISTS edges_target ON edges(target_id, relation);
    CREATE TABLE IF NOT EXISTS entity_text (
      entity_id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
      loro_snapshot BLOB NOT NULL, plain_text TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(entity_id UNINDEXED, title, plain_text, traits);
  `);

  function write<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function index(id: string) {
    db.prepare('DELETE FROM entities_fts WHERE entity_id = ?').run(id);
    db.prepare(`INSERT INTO entities_fts SELECT e.id, e.title, t.plain_text, e.traits FROM ${tables} WHERE e.id = ?`).run(id);
  }

  function find(id: string) {
    const row = db.prepare(`SELECT ${columns} FROM ${tables} WHERE e.id = ?`).get(id);
    return row ? entity(row) : null;
  }

  function requireEntity(id: string) {
    return db.prepare('SELECT * FROM entities WHERE id = ?').get(id) ?? missing();
  }

  function removeFile(id: string | null) {
    if (id) rmSync(join(blobsDir, id), { force: true });
  }

  function setBlob(id: string, value: BlobMetadata | null) {
    return write(() => {
      const old = requireEntity(id).blob_id as string | null;
      if (value || old) {
        db.prepare('UPDATE entities SET blob_id=?, blob_name=?, blob_mime=?, blob_size=?, updated_at=? WHERE id=?')
          .run(value?.id ?? null, value?.name ?? null, value?.mime ?? null, value?.size ?? null, Date.now(), id);
      }
      return old;
    });
  }

  function links(id: string, outgoing: boolean): LinkedGraphEntity[] {
    const [from, to] = outgoing ? ['source_id', 'target_id'] : ['target_id', 'source_id'];
    return db.prepare(`SELECT ${columns}, x.id AS edge_id, x.relation, x.created_at AS edge_created_at
      FROM ${tables} JOIN edges x ON x.${to} = e.id WHERE x.${from} = ? ORDER BY ${edited}, x.id`)
      .all(id).map(row => ({
        edge_id: String(row.edge_id), relation: String(row.relation),
        edge_created_at: Number(row.edge_created_at), entity: entity(row),
      }));
  }

  return {
    close() { db.close(); },

    listEntities({ recent, roots, q = '', limit }: ListOptions = {}) {
      check(limit === undefined || (Number.isSafeInteger(limit) && limit >= 0), 'limit');
      const match = q.match(/[\p{L}\p{N}_]+/gu)?.map(token => `"${token}"*`).join(' ');
      if (q.trim() && !match) return [];
      const order = match ? 'bm25(entities_fts), ' : recent ? 'COALESCE(e.last_opened_at, e.updated_at) DESC, ' : '';
      return db.prepare(`SELECT ${columns} FROM ${tables}
        ${match ? 'JOIN entities_fts f ON f.entity_id = e.id WHERE entities_fts MATCH ?' : 'WHERE 1'}
        ${roots ? 'AND e.is_root = 1' : ''} ORDER BY ${order}${edited} LIMIT ?`)
        .all(...(match ? [match] : []), limit ?? -1).map(entity);
    },

    createEntity({ id = randomUUID(), title, traits = {}, is_root = false, plain_text = '',
      created_at = Date.now(), updated_at = created_at, last_opened_at = null }: CreateEntity) {
      check(nonempty(id), 'id');
      check(validString(title), 'title');
      check(validString(plain_text), 'plain_text');
      check(typeof is_root === 'boolean', 'is_root');
      check(Number.isSafeInteger(created_at) && Number.isSafeInteger(updated_at) &&
        (last_opened_at === null || Number.isSafeInteger(last_opened_at)), 'timestamp');
      const json = serializeTraits(traits);
      return write(() => {
        const result = db.prepare(`INSERT INTO entities (id, title, traits, is_root, created_at, updated_at, last_opened_at)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .run(id, title, json, Number(is_root), created_at, updated_at, last_opened_at);
        if (!result.changes) conflict('Entity already exists');
        const text = editText(plain_text)!;
        db.prepare('INSERT INTO entity_text (entity_id, loro_snapshot, plain_text, updated_at) VALUES (?, ?, ?, ?)')
          .run(id, text.snapshot, text.plain_text, updated_at);
        index(id);
        return find(id)!;
      });
    },

    getEntity(id: string): GraphEntityDetail | null {
      const item = find(id);
      return item && { ...item, children: links(id, true), backlinks: links(id, false) };
    },

    updateEntity(id: string, patch: EntityPatch) {
      return write(() => {
        const row = requireEntity(id);
        const { title = String(row.title), is_root = Boolean(row.is_root), opened = false,
          last_opened_at = row.last_opened_at ?? null } = patch;
        check(validString(title), 'title');
        check(typeof is_root === 'boolean', 'is_root');
        check(typeof opened === 'boolean', 'opened');
        check(last_opened_at === null || Number.isSafeInteger(last_opened_at), 'last_opened_at');
        const traits = patch.traits === undefined ? String(row.traits) : serializeTraits(patch.traits);
        const reindex = title !== row.title || traits !== row.traits;
        const now = Date.now();
        const updated = reindex || Number(is_root) !== row.is_root ? now : Number(row.updated_at);
        db.prepare('UPDATE entities SET title=?, traits=?, is_root=?, last_opened_at=?, updated_at=? WHERE id=?')
          .run(title, traits, Number(is_root), opened ? now : last_opened_at, updated, id);
        if (reindex) index(id);
        return find(id)!;
      });
    },

    updateEntityText(id: string, nextText: string, { expected_revision }: { expected_revision?: number } = {}) {
      check(validString(nextText), 'plain_text');
      check(expected_revision === undefined || Number.isSafeInteger(expected_revision), 'expected_revision');
      return write(() => {
        const row = db.prepare('SELECT * FROM entity_text WHERE entity_id = ?').get(id) ?? missing();
        const revision = Number(row.revision);
        if (expected_revision !== undefined && expected_revision !== revision) conflict('Revision mismatch');
        const text = editText(nextText, new Uint8Array(row.loro_snapshot as Uint8Array));
        if (!text) return { entity_id: id, plain_text: String(row.plain_text), revision, updated_at: Number(row.updated_at) };
        const updated_at = Date.now();
        db.prepare('UPDATE entity_text SET loro_snapshot=?, plain_text=?, revision=revision+1, updated_at=? WHERE entity_id=?')
          .run(text.snapshot, text.plain_text, updated_at, id);
        db.prepare('UPDATE entities SET updated_at=? WHERE id=?').run(updated_at, id);
        index(id);
        return { entity_id: id, plain_text: text.plain_text, revision: revision + 1, updated_at };
      });
    },

    deleteEntity(id: string) {
      const old = write(() => {
        const row = requireEntity(id);
        db.prepare('DELETE FROM entities WHERE id = ?').run(id);
        db.prepare('DELETE FROM entities_fts WHERE entity_id = ?').run(id);
        return row.blob_id as string | null;
      });
      removeFile(old);
    },

    createEdge({ id = randomUUID(), source_id, target_id, relation = 'contains', created_at = Date.now() }: CreateEdge): GraphEdge {
      check([id, source_id, target_id, relation].every(nonempty), 'edge');
      check(Number.isSafeInteger(created_at), 'created_at');
      if (source_id === target_id) conflict('Self-loop');
      return write(() => {
        requireEntity(source_id);
        requireEntity(target_id);
        if (relation === 'contains') {
          const edges = db.prepare("SELECT source_id, target_id FROM edges WHERE relation = 'contains'").all()
            .map(row => ({ source_id: String(row.source_id), target_id: String(row.target_id) }));
          if (wouldCreateCycle(edges, source_id, target_id)) conflict('Containment cycle');
        }
        if (!db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
          .run(id, source_id, target_id, relation, created_at).changes) conflict('Edge already exists');
        return { id, source_id, target_id, relation, created_at };
      });
    },

    deleteEdge(id: string) {
      if (!db.prepare('DELETE FROM edges WHERE id = ?').run(id).changes) missing();
    },

    getChildren(id: string) { requireEntity(id); return links(id, true); },
    getBacklinks(id: string) { requireEntity(id); return links(id, false); },

    attachBlob(entityId: string, { data, name, mime }: { data: Uint8Array; name: string; mime: string }) {
      requireEntity(entityId);
      const base = mime.split(';', 1)[0]!.trim().toLowerCase();
      const blob = {
        id: randomUUID(), size: data.byteLength,
        name: name.split(/[\\/]/).at(-1)!.replace(/\p{Cc}/gu, '').trim().toWellFormed() || 'attachment',
        mime: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base) ? base : 'application/octet-stream',
      };
      let old;
      try {
        writeFileSync(join(blobsDir, blob.id), data);
        old = setBlob(entityId, blob);
      } catch (error) {
        removeFile(blob.id);
        throw error;
      }
      removeFile(old);
      return { entity_id: entityId, blob };
    },

    getBlob(id: string) {
      check(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id), 'blob id');
      const row = db.prepare('SELECT * FROM entities WHERE blob_id = ?').get(id);
      const path = join(blobsDir, id);
      if (!row || !existsSync(path)) missing();
      return { path, blob: blob(row) };
    },

    deleteBlob(entityId: string) {
      removeFile(setBlob(entityId, null));
      return { entity_id: entityId, blob: null };
    },

    resetAll() {
      write(() => db.exec('DELETE FROM entities_fts; DELETE FROM entities;'));
      for (const id of readdirSync(blobsDir)) removeFile(id);
    },
  };
}
