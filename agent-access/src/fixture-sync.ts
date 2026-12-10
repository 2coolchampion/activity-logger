import { z } from 'zod';
import { fixtureJournal as journal, fixturePath as prefix, migrationNoteId } from './fixture-journal';
import { readMigrationPayloads, type MigrationPayloadRef } from './migration-payload';

interface FixtureEnv {
  SYNC: D1Database;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
  FIXTURE_SUPPORTED_SYNC_VERSIONS?: string;
  SYNCED_QUERY_FIXTURE?: string;
  MIGRATION_ACTIVATION_FIXTURE?: true;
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
interface FeedRow extends MigrationPayloadRef {
  note_id: string;
  revision: number;
  text: string | null;
  cursor: string;
  operation_kind?: string | null;
  created_at_ms?: number | null;
  edited_at_ms?: number | null;
  capture_zone?: string | null;
  created_by_connection?: string | null;
  created_by_client?: string | null;
  created_by_label?: string | null;
  accepted_at_ms?: number | null;
  source_created_at_ms?: number | null;
}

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
    const supported = env.FIXTURE_SUPPORTED_SYNC_VERSIONS;
    const version = request.headers.get('X-Fixture-Sync-Version') ?? '1';
    if (supported !== undefined && !supported.split(',').map((item) => item.trim()).includes(version)) {
      return error('update_required', 426);
    }
    const path = url.pathname.slice(prefix.length);
    const migration = Boolean(env.MIGRATION_ACTIVATION_FIXTURE);
    if (migration && path !== '') {
      if (request.method !== 'GET') return error('forbidden', 403);
      if (!await migrationJournalActive(env.SYNC)) return error('not_found', 404);
    }
    if (request.method === 'POST' && path === '/operations') {
      return write(request, env.SYNC, client, env.SYNCED_QUERY_FIXTURE === 'true');
    }
    if (request.method === 'POST' && path === '/compact') {
      return client === 'b' ? compact(env.SYNC) : error('forbidden', 403);
    }
    if (request.method === 'GET') {
      if (path === '') return json({ journal, client });
      const response = await readJournal(path, url, env.SYNC, migration);
      // Materializing notes can span multiple fragment reads. Recheck access after materialization
      // so a rollback that fenced the journal in the meantime withholds the retained copy.
      return migration && !await migrationJournalActive(env.SYNC) ? error('not_found', 404) : response;
    }
    return error('not_found', 404);
  },
} satisfies ExportedHandler<FixtureEnv>;

async function migrationJournalActive(db: D1Database) {
  const state = await db.prepare('SELECT active FROM synced_fixture_journals WHERE journal = ?')
    .bind(journal).first<{ active: number }>();
  return state?.active === 1;
}

async function readJournal(path: string, url: URL, db: D1Database, migration: boolean) {
  if (path === '/changes') return acceptedChangesPage(url, db, migration);
  if (path === '/snapshot') return json(await readAcceptedSnapshot(db, migration));
  if (path.startsWith('/notes/')) {
    const id = path.slice(7);
    if (migration ? migrationNoteId.test(id) : uuid.safeParse(id).success) {
      const row = await db.prepare(current).bind(journal, migration ? id : id.toLowerCase()).first<OutcomeRow>();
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

export async function acceptedChangesPage(url: URL, db: D1Database, migration: boolean, journalId = journal) {
  const after = url.searchParams.get('after');
  const limit = Number(url.searchParams.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error('invalid_limit', 400);
  if (after !== null && !uuid.safeParse(after).success) return error('invalid_cursor', 400);
  // Resolve the checkpoint and read the page in one SQLite statement so compaction
  // can't remove changes while a reader is between those two steps.
  const { results } = await db.prepare(`WITH floor AS (
      SELECT sequence, cursor FROM fixture_feed_floor WHERE journal = ?1
    ), checkpoint AS (
      SELECT CASE WHEN ?2 IS NULL AND NOT EXISTS (SELECT 1 FROM floor) THEN 0
        ELSE coalesce((SELECT sequence FROM fixture_feed WHERE journal = ?1 AND cursor = ?2),
          (SELECT sequence FROM floor WHERE cursor = ?2)) END AS after_sequence
    ), page AS (
      SELECT * FROM fixture_feed WHERE journal = ?1 AND sequence > (SELECT after_sequence FROM checkpoint)
      ORDER BY sequence LIMIT ?3
    )
    SELECT checkpoint.after_sequence, EXISTS (
      SELECT 1 FROM operations WHERE journal = ?1 AND cursor = ?2 AND accepted = 1
    ) AS known_cursor, page.*${migration
      ? ', o.operation_id, o.operation_kind, o.migration_first_batch, o.migration_last_batch, o.created_at_ms, o.edited_at_ms, o.capture_zone, o.created_by_connection, o.created_by_client, o.created_by_label, o.accepted_at_ms, o.source_created_at_ms'
      : ''}
    FROM checkpoint LEFT JOIN page ON true
    ${migration ? 'LEFT JOIN operations o ON o.sequence = page.sequence AND o.journal = page.journal' : ''}
    ORDER BY page.sequence`)
    .bind(journalId, after, limit + 1).all<FeedRow & { after_sequence: number | null; known_cursor: number }>();
  const position = results[0];
  if (!position) throw new Error('Fixture feed position is missing');
  if (position.after_sequence === null) {
    return after === null || position.known_cursor ? error('resync_required', 410) : error('invalid_cursor', 400);
  }
  const items = results.filter((row) => row.cursor !== null);
  const page = items.slice(0, limit);
  return json({
    changes: await acceptedChanges(db, page),
    cursor: page.at(-1)?.cursor ?? after,
    more: items.length > limit,
  });
}

export async function readAcceptedSnapshot(db: D1Database, migration: boolean, journalId = journal) {
  // D1 batches are transactions. Notes, retired identities and the checkpoint
  // describe the same journal state even if other clients write concurrently.
  const [active, retired, checkpoint] = await db.batch<FeedRow>([
    db.prepare(`WITH versions AS (
      SELECT note_id, result_revision AS revision, result_text AS text,
        ${migration
          ? 'operation_id, operation_kind, migration_first_batch, migration_last_batch, created_at_ms, edited_at_ms, capture_zone, created_by_connection, created_by_client, created_by_label, accepted_at_ms, source_created_at_ms,'
          : ''}
        row_number() OVER (PARTITION BY note_id ORDER BY result_revision DESC) AS position
      FROM operations AS o WHERE journal = ?1 AND accepted = 1 AND NOT EXISTS (
        SELECT 1 FROM retired_notes WHERE journal = o.journal AND note_id = o.note_id
      )
    ) SELECT * FROM versions WHERE position = 1 ORDER BY note_id`).bind(journalId),
    db.prepare('SELECT note_id, revision FROM retired_notes WHERE journal = ? ORDER BY note_id').bind(journalId),
    db.prepare(`SELECT coalesce((SELECT cursor FROM fixture_feed WHERE journal = ?1 ORDER BY sequence DESC LIMIT 1),
      (SELECT cursor FROM fixture_feed_floor WHERE journal = ?1)) AS cursor`).bind(journalId),
  ]);
  const position = checkpoint?.results[0];
  if (!active || !retired || !position) throw new Error('Fixture snapshot batch is incomplete');
  return {
    notes: await acceptedChanges(db, active.results),
    retired: retired.results.map((row) => tombstone(row.note_id, row.revision)),
    cursor: position.cursor,
  };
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

async function acceptedChanges(db: D1Database, rows: FeedRow[]) {
  const migrations = await readMigrationPayloads(db, rows);
  return rows.map((row, index) => {
    if (row.text === null) return tombstone(row.note_id, row.revision);
    const migration = migrations.get(index);
    const provenance = row.created_by_connection ? (
      row.operation_kind === 'edit' ? {
        connectionId: row.created_by_connection,
        clientName: row.created_by_client ?? null,
        label: row.created_by_label ?? null,
        createdAtMs: row.created_at_ms ?? null,
        editedAtMs: row.edited_at_ms ?? null,
        sourceEditedAtMs: row.source_created_at_ms ?? null,
        acceptedAtMs: row.accepted_at_ms ?? null,
        captureZone: row.capture_zone ?? null,
      } : {
        connectionId: row.created_by_connection,
        clientName: row.created_by_client ?? null,
        label: row.created_by_label ?? null,
        createdAtMs: row.created_at_ms ?? null,
        sourceCreatedAtMs: row.source_created_at_ms ?? null,
        acceptedAtMs: row.accepted_at_ms ?? null,
        captureZone: row.capture_zone ?? null,
      }
    ) : undefined;
    return {
      noteId: row.note_id,
      revision: row.revision,
      text: row.text,
      ...(migration ? { migration } : {}),
      ...(provenance ? { provenance } : {}),
    };
  });
}

function tombstone(noteId: string, revision: number) {
  return { noteId, revision, deleted: true };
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
