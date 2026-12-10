import { z } from 'zod';
import { readAcceptedChanges, readAcceptedSnapshot, tombstone } from './accepted-journal';
import { fixtureJournal as journal, fixturePath as prefix } from './fixture-journal';
import { readMigrationPayloads, type MigrationPayloadRef } from './migration-payload';

interface FixtureEnv {
  SYNC: D1Database;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
  SYNCED_QUERY_FIXTURE?: string;
}

interface OutcomeRow extends MigrationPayloadRef {
  note_id: string;
  request_note_id: string | null;
  result_revision: number | null;
  result_text: string | null;
  operation_kind: 'save' | 'delete';
  deleted_revision: number | null;
  client: string;
  base_revision: number | null;
  incoming_text: string;
  accepted: number;
  fixture_occurred_at_ms: number | null;
}

const keyPattern = /^[a-f0-9]{64}$/;
const uuid = z.uuid();
const operationIdentity = { journalId: z.literal(journal), operationId: uuid, noteId: uuid };
const operation = z.union([
  z.strictObject({
    ...operationIdentity,
    baseRevision: z.int().positive().nullable(),
    text: z.enum(['Walked 5 minutes.', 'Walked 10 minutes.', 'Walked 15 minutes.', 'Walked 20 minutes.']),
    occurredAt: z.iso.datetime({ offset: true }).refine((value) => !/\.\d{4}/.test(value)).optional(),
  }),
  z.strictObject({ ...operationIdentity, baseRevision: z.int().positive(), kind: z.literal('delete') }),
]);
const current = `SELECT * FROM operations AS o
  WHERE journal = ?1 AND note_id = ?2 AND accepted = 1 AND NOT EXISTS (
    SELECT 1 FROM retired_notes WHERE journal = o.journal AND note_id = o.note_id
  ) ORDER BY result_revision DESC LIMIT 1`;
const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return error('not_found', 404);
    const client = authenticate(request, env);
    if (!client) return error('unauthorized', 401);
    const path = url.pathname.slice(prefix.length);
    if (request.method === 'POST' && path === '/operations') {
      return write(request, env.SYNC, client, env.SYNCED_QUERY_FIXTURE === 'true');
    }
    if (request.method === 'POST' && path === '/compact') {
      return client === 'b' ? compact(env.SYNC) : error('forbidden', 403);
    }
    if (request.method === 'GET') {
      if (path === '') return json({ journal, client });
      return readJournal(path, url, env.SYNC);
    }
    return error('not_found', 404);
  },
} satisfies ExportedHandler<FixtureEnv>;

async function readJournal(path: string, url: URL, db: D1Database) {
  if (path === '/changes') {
    const page = await readAcceptedChanges(db, journal, url.searchParams, 'summary');
    return page.error ? error(page.error, page.error === 'resync_required' ? 410 : 400) : json(page);
  }
  if (path === '/snapshot') return json(await readAcceptedSnapshot(db, journal, 'summary'));
  if (path.startsWith('/notes/')) {
    const id = path.slice(7);
    if (uuid.safeParse(id).success) {
      const row = await db.prepare(current).bind(journal, id.toLowerCase()).first<OutcomeRow>();
      if (row) {
        const payload = (await readMigrationPayloads(db, [row])).get(0);
        return json({ ...note(row), ...(payload ? { migration: payload } : {}) });
      }
    }
  }
  return error('not_found', 404);
}

function authenticate(request: Request, env: FixtureEnv) {
  const a = env.FIXTURE_KEY_A ?? '';
  const b = env.FIXTURE_KEY_B ?? '';
  const key = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!key || !keyPattern.test(a) || !keyPattern.test(b) || a === b) return null;
  const actual = encoder.encode(key);
  if (crypto.subtle.timingSafeEqual(actual, encoder.encode(a))) return 'a';
  if (crypto.subtle.timingSafeEqual(actual, encoder.encode(b))) return 'b';
  return null;
}

async function write(request: Request, db: D1Database, client: string, queryFixture: boolean) {
  const parsed = operation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return error('invalid_operation', 400);
  const { operationId, noteId: requestNoteId, baseRevision } = parsed.data;
  const noteId = requestNoteId.toLowerCase();
  const kind = 'kind' in parsed.data ? parsed.data.kind : 'save';
  const text = 'text' in parsed.data ? parsed.data.text : '';
  const occurredAt = 'occurredAt' in parsed.data ? parsed.data.occurredAt : undefined;
  const suppliedTime = occurredAt === undefined ? null : Date.parse(occurredAt);
  if (suppliedTime !== null && (!queryFixture || !Number.isFinite(suppliedTime))) {
    return error('invalid_operation', 400);
  }
  const timestamp = suppliedTime ?? Date.now();
  // One SQLite write decides against the current accepted revision and records the result.
  // D1 executes it and the outcome read as a transaction. The unique operation key makes
  // concurrent retries return the same immutable row without another accepted revision.
  const [, outcome] = await db.batch<OutcomeRow>([
    db.prepare(`WITH latest AS (${current}),
      baseline AS (SELECT (SELECT result_revision FROM latest) AS revision,
        (SELECT result_text FROM latest) AS text,
        (SELECT created_at_ms FROM latest) AS created_at_ms,
        (SELECT capture_zone FROM latest) AS capture_zone,
        (SELECT edited_at_ms FROM latest) AS edited_at_ms,
        (SELECT revision FROM retired_notes WHERE journal = ?1 AND note_id = ?2) AS retired_revision),
      decision AS (SELECT *, retired_revision IS NULL AND revision IS ?5 AS accepts FROM baseline)
      INSERT INTO operations (journal, note_id, operation_id, client, base_revision, incoming_text,
        accepted, result_revision, result_text, cursor, operation_kind, deleted_revision, request_note_id,
        fixture_occurred_at_ms, created_at_ms, edited_at_ms, capture_zone)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, accepts,
        CASE WHEN accepts THEN coalesce(revision, 0) + 1 ELSE revision END,
        CASE WHEN accepts THEN ?6 ELSE text END,
        CASE WHEN accepts THEN ?7 ELSE NULL END, ?8, retired_revision, ?9, ?10,
        CASE WHEN accepts AND ?8 = 'save' AND revision IS NULL THEN ?11 ELSE created_at_ms END,
        CASE WHEN accepts AND ?8 = 'save' AND revision IS NOT NULL AND ?6 IS NOT text THEN ?11 ELSE edited_at_ms END,
        CASE WHEN accepts AND ?8 = 'save' AND revision IS NULL THEN 'UTC' ELSE capture_zone END
      FROM decision WHERE true ON CONFLICT (journal, operation_id) DO NOTHING`)
      .bind(journal, noteId, operationId, client, baseRevision, text, crypto.randomUUID(), kind,
        noteId === requestNoteId ? null : requestNoteId, suppliedTime, timestamp),
    db.prepare('SELECT * FROM operations WHERE journal = ? AND operation_id = ?').bind(journal, operationId),
  ]);
  const row = outcome?.results[0];
  if (!row) throw new Error('Fixture operation outcome is missing');
  if (row.client !== client || (row.request_note_id ?? row.note_id) !== requestNoteId || row.base_revision !== baseRevision ||
    row.incoming_text !== text || row.operation_kind !== kind || row.fixture_occurred_at_ms !== suppliedTime) {
    return error('operation_id_reused', 409);
  }
  if (row.deleted_revision !== null) {
    return json({ kind: 'deleted', tombstone: tombstone(noteId, row.deleted_revision), incomingText: row.incoming_text });
  }
  if (row.accepted) {
    if (row.operation_kind === 'delete') {
      if (row.result_revision === null) throw new Error('Accepted deletion revision is missing');
      return json({ kind: 'accepted', tombstone: tombstone(noteId, row.result_revision) });
    }
    return json({ kind: 'accepted', note: note(row) });
  }
  return json({ kind: 'conflict', note: note(row), incomingText: row.incoming_text });
}

async function compact(db: D1Database) {
  await db.batch([
    db.prepare(`INSERT INTO fixture_feed_floor (journal, sequence, cursor)
      SELECT journal, sequence, cursor FROM fixture_feed WHERE journal = ? ORDER BY sequence DESC LIMIT 1
      ON CONFLICT (journal) DO UPDATE SET sequence = excluded.sequence, cursor = excluded.cursor`).bind(journal),
    db.prepare(`DELETE FROM fixture_feed WHERE journal = ?1
      AND sequence <= (SELECT sequence FROM fixture_feed_floor WHERE journal = ?1)`).bind(journal),
  ]);
  return json({ compacted: true });
}

function note(row: OutcomeRow) {
  return row.result_revision !== null
    ? { noteId: row.note_id, revision: row.result_revision, text: row.result_text }
    : null;
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return json({ error: code }, status);
}
