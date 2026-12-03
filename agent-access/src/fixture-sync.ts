import { z } from 'zod';

interface FixtureEnv {
  SYNC: D1Database;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
  SYNCED_QUERY_FIXTURE?: string;
}

interface OutcomeRow {
  note_id: string;
  result_revision: number | null;
  result_text: string | null;
  cursor: string | null;
  client: string;
  base_revision: number | null;
  incoming_text: string;
  accepted: number;
  fixture_occurred_at_ms: number | null;
}

export const fixtureJournal = 'synthetic-walk';
const journal = fixtureJournal;
const prefix = '/v1/fixture';
const keyPattern = /^[a-f0-9]{64}$/;
const uuid = z.uuid();
const operation = z.strictObject({
  journalId: z.literal(journal),
  operationId: uuid,
  noteId: uuid,
  baseRevision: z.int().positive().nullable(),
  text: z.enum(['Walked 5 minutes.', 'Walked 10 minutes.', 'Walked 15 minutes.', 'Walked 20 minutes.']),
});
const timedOperation = operation.extend({
  occurredAt: z.iso.datetime({ offset: true }).refine((value) => !/\.\d{4}/.test(value)).optional(),
});
const current = `SELECT * FROM operations
  WHERE journal = ?1 AND note_id = ?2 AND accepted = 1
  ORDER BY result_revision DESC LIMIT 1`;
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
    if (request.method === 'GET') {
      if (path === '') return json({ journal, client });
      if (path === '/changes') return changes(url, env.SYNC);
      if (path.startsWith('/notes/') && uuid.safeParse(path.slice(7)).success) {
        const row = await env.SYNC.prepare(current).bind(journal, path.slice(7)).first<OutcomeRow>();
        if (row) return json(note(row));
      }
    }
    return error('not_found', 404);
  },
} satisfies ExportedHandler<FixtureEnv>;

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
  const parsed = timedOperation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return error('invalid_operation', 400);
  const { operationId, noteId, baseRevision, text, occurredAt } = parsed.data;
  if (occurredAt !== undefined && (!queryFixture || !Number.isFinite(Date.parse(occurredAt)))) {
    return error('invalid_operation', 400);
  }
  const suppliedTime = occurredAt === undefined ? null : Date.parse(occurredAt);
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
        (SELECT edited_at_ms FROM latest) AS edited_at_ms),
      decision AS (SELECT *, revision IS ?5 AS accepts FROM baseline)
      INSERT INTO operations (journal, note_id, operation_id, client, base_revision, incoming_text,
        accepted, result_revision, result_text, cursor, fixture_occurred_at_ms,
        created_at_ms, edited_at_ms, capture_zone)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, accepts,
        CASE WHEN accepts THEN coalesce(revision, 0) + 1 ELSE revision END,
        CASE WHEN accepts THEN ?6 ELSE text END,
        CASE WHEN accepts THEN ?7 ELSE NULL END, ?8,
        CASE WHEN accepts AND revision IS NULL THEN ?9 ELSE created_at_ms END,
        CASE WHEN accepts AND revision IS NOT NULL AND ?6 IS NOT text THEN ?9 ELSE edited_at_ms END,
        CASE WHEN accepts AND revision IS NULL THEN 'UTC' ELSE capture_zone END
      FROM decision WHERE true ON CONFLICT (journal, operation_id) DO NOTHING`)
      .bind(journal, noteId, operationId, client, baseRevision, text, crypto.randomUUID(), suppliedTime, timestamp),
    db.prepare('SELECT * FROM operations WHERE journal = ? AND operation_id = ?').bind(journal, operationId),
  ]);
  const row = outcome.results[0];
  if (row.client !== client || row.note_id !== noteId || row.base_revision !== baseRevision
    || row.incoming_text !== text || row.fixture_occurred_at_ms !== suppliedTime) {
    return error('operation_id_reused', 409);
  }
  return row.accepted
    ? json({ kind: 'accepted', note: note(row) })
    : json({ kind: 'conflict', note: note(row), incomingText: row.incoming_text });
}

async function changes(url: URL, db: D1Database) {
  const after = url.searchParams.get('after');
  const limit = Number(url.searchParams.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error('invalid_limit', 400);
  let sequence = 0;
  if (after !== null) {
    const checkpoint = uuid.safeParse(after).success && await db.prepare(
      'SELECT sequence FROM operations WHERE journal = ? AND cursor = ? AND accepted = 1',
    ).bind(journal, after).first<number>('sequence');
    if (!checkpoint) return error('invalid_cursor', 400);
    sequence = checkpoint;
  }
  const { results } = await db.prepare(`SELECT * FROM operations
    WHERE journal = ? AND accepted = 1 AND sequence > ? ORDER BY sequence LIMIT ?`)
    .bind(journal, sequence, limit + 1).all<OutcomeRow>();
  const page = results.slice(0, limit);
  return json({ changes: page.map(note), cursor: page.at(-1)?.cursor ?? after, more: results.length > limit });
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
