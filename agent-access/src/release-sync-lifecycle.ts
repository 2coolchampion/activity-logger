import { z } from 'zod';
import { acceptedWrites } from './migration-accepted-writes';
import { readMigrationParts } from './migration-payload';
import { ownerCodePattern } from './owner-auth';
import { digest, maxBodyBytes, parseBatch, parseJson, summarize, type Batch } from './staging-protocol';

type SessionAuth = { journal: string; session: string; credentialHash: string; owner: string };
type Bindings = readonly [journal: string, session: string, credentialHash: string, owner: string];
type Finish = { state: 'open' | 'cancelled' | 'rolled_back'; through: number | null; cursor: string | null; removed: number };
type BatchRow = {
  request_body: string;
  final: number;
  accepted: number | null;
  result_revision: number | null;
  deleted_revision: number | null;
};

export const receiptSchema = z.strictObject({ number: z.int().positive(), digest: z.string().regex(ownerCodePattern) });
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const sessionAuth = `EXISTS (SELECT 1 FROM release_stage_installations i
  WHERE i.journal = ?1 AND i.session_id = ?2 AND i.credential_hash = ?3 AND i.owner = ?4)`;
const cancelledAuth = `EXISTS (SELECT 1 FROM release_stage_cancellations c
  WHERE c.journal = ?1 AND c.session_id = ?2 AND c.credential_hash = ?3 AND c.owner = ?4)`;
const unfinished = `NOT EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2)`;
const removed = `EXISTS (SELECT 1 FROM migration_fixture_activation
  WHERE journal = ?1 AND session_id = ?2 AND original_phone_removed_at_ms IS NOT NULL)`;
const activeStage = `${sessionAuth} AND ${unfinished} AND EXISTS (
  SELECT 1 FROM migration_fixture_activation a JOIN synced_fixture_journals j USING (journal)
  WHERE a.journal = ?1 AND a.session_id = ?2 AND a.active = 1 AND j.active = 1
    AND a.original_phone_removed_at_ms IS NULL
)`;
const liveBatch = `${activeStage} AND ?5 > (SELECT through_batch FROM migration_fixture_activation WHERE session_id = ?2)`;

export async function releaseSyncLifecycle(request: Request, db: D1Database, auth: SessionAuth, action: string) {
  const bindings = [auth.journal, auth.session, auth.credentialHash, auth.owner] as const;
  if (action === 'finish' && request.method === 'GET') {
    return finishStatus(await readFinish(db, bindings).first<Finish>());
  }
  if (request.method === 'POST') {
    switch (action) {
      case 'live-batches': return writeLiveBatch(request, db, bindings);
      case 'cancel': return cancel(db, bindings);
      case 'rollback': return rollback(db, bindings);
      case 'reconcile': return reconcile(request, db, bindings);
    }
  }
  return error('not_found', 404);
}

function readFinish(db: D1Database, bindings: Bindings) {
  return db.prepare(`SELECT coalesce(f.state, 'open') AS state, f.through_batch AS through, f.cursor, ${removed} AS removed
    FROM (SELECT ?2 AS session_id) AS s LEFT JOIN migration_fixture_finishes f USING (session_id)
    WHERE ${sessionAuth} OR (${cancelledAuth} AND f.state = 'cancelled')`).bind(...bindings);
}

function finishStatus(outcome: Finish | null | undefined, expected?: 'cancelled' | 'rolled_back') {
  if (!outcome) return error('unauthorized', 401);
  if (outcome.removed) return error('device_removed', 401);
  if (expected && outcome.state !== expected) return error('finish_conflict', 409);
  return reply(outcome.state === 'rolled_back'
    ? { state: outcome.state, through: outcome.through, cursor: outcome.cursor }
    : { state: outcome.state });
}

async function cancel(db: D1Database, bindings: Bindings) {
  const unsealed = `${sessionAuth} AND ${unfinished}
    AND EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 0)
    AND NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?1)`;
  // The receipt keeps only the authentication needed to confirm this cancellation.
  // The same transaction removes the old stage and releases its enrollment slot.
  const results = await db.batch<Finish>([
    db.prepare(`INSERT INTO migration_fixture_finishes (session_id, state, through_batch)
      SELECT ?2, 'cancelled', 0 WHERE ${unsealed}`).bind(...bindings),
    db.prepare(`INSERT INTO release_stage_cancellations (session_id, journal, credential_hash, owner)
      SELECT ?2, ?1, ?3, ?4 WHERE ${sessionAuth} AND EXISTS (
        SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2 AND state = 'cancelled'
      ) ON CONFLICT (session_id) DO NOTHING`).bind(...bindings),
    db.prepare(`DELETE FROM staged_text_batches WHERE session_id = ?2 AND ${cancelledAuth}`).bind(...bindings),
    db.prepare(`DELETE FROM staged_text_versions WHERE session_id = ?2 AND ${cancelledAuth}`).bind(...bindings),
    db.prepare(`DELETE FROM release_stage_requests WHERE journal = ?1 AND id = ?2 AND ${cancelledAuth}`).bind(...bindings),
    db.prepare(`DELETE FROM release_stage_installations WHERE journal = ?1 AND session_id = ?2 AND ${cancelledAuth}`).bind(...bindings),
    readFinish(db, bindings),
  ]);
  return finishStatus(results.at(-1)?.results[0], 'cancelled');
}

async function rollback(db: D1Database, bindings: Bindings) {
  // The receipt and the read/write fence commit together. The accepted data and
  // its history are retained for deliberate owner cleanup.
  const results = await db.batch<Finish>([
    db.prepare(`INSERT INTO migration_fixture_finishes (session_id, state, through_batch, cursor)
      SELECT ?2, 'rolled_back', coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?2), 0),
        coalesce((SELECT cursor FROM fixture_feed WHERE journal = ?1 ORDER BY sequence DESC LIMIT 1),
          (SELECT cursor FROM fixture_feed_floor WHERE journal = ?1))
      WHERE ${activeStage}`).bind(...bindings),
    db.prepare(`UPDATE synced_fixture_journals SET active = 0 WHERE journal = ?1 AND ${sessionAuth}
      AND EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2 AND state = 'rolled_back')`).bind(...bindings),
    readFinish(db, bindings),
  ]);
  return finishStatus(results.at(-1)?.results[0], 'rolled_back');
}

async function writeLiveBatch(request: Request, db: D1Database, bindings: Bindings) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return error('batch_size', 413);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBodyBytes) return error('batch_size', 413);
  let body: string;
  try { body = decoder.decode(bytes); } catch { return error('invalid_batch', 400); }
  const batch = parseBatch(body, 'live');
  if (!batch) return error('invalid_batch', 400);

  const batchBindings = [...bindings, batch.number] as const;
  const [gate, prior] = await db.batch<{ authorized: number; removed: number; active: number } | BatchRow>([
    db.prepare(`SELECT ${sessionAuth} AS authorized, ${removed} AS removed, (${liveBatch}) AS active`).bind(...batchBindings),
    storedBatch(db, batchBindings, liveBatch),
  ]);
  const access = gate?.results[0] as { authorized: number; removed: number; active: number } | undefined;
  if (!access || !prior) throw new Error('Live batch access check is incomplete');
  if (!access.authorized) return error('unauthorized', 401);
  if (access.removed) return error('device_removed', 401);
  if (!access.active) return error('stage_closed', 409);
  const stored = prior.results[0] as BatchRow | undefined;
  if (stored) return acknowledge(stored, batch.number, body);

  const event = await readLiveEvent(db, bindings[1], batch);
  if (!event) return error('unexpected_batch', 409);
  // Recheck authentication and the live fence in the transaction that appends the
  // exact bytes, applies a complete event and reads back its durable receipt.
  const statements = [db.prepare(`INSERT INTO staged_text_batches (session_id, batch_number, request_body)
      SELECT ?2, ?5, ?6 WHERE ${liveBatch}
        AND ?5 = coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?2), 0) + 1`)
    .bind(...batchBindings, body)];
  if (event.note) {
    const note = event.note;
    const hasRequestedBase = batch.baseRevision !== undefined ? 1 : 0;
    const requestedBase = batch.baseRevision ?? null;
    statements.push(db.prepare(acceptedWrites(`
      SELECT ?2 AS session_id, CAST(?7 AS INTEGER) AS event_number, ?8 AS note_id, ?9 AS first_batch,
        ?5 AS last_batch, ?10 AS text, ?11 AS created_at_ms, ?12 AS edited_at_ms, ?13 AS capture_zone,
        ?14 AS has_requested_base, ?15 AS requested_base
      WHERE ${liveBatch} AND EXISTS (SELECT 1 FROM staged_text_batches
        WHERE session_id = ?2 AND batch_number = ?5 AND request_body = ?6)
      AND NOT EXISTS (SELECT 1 FROM operations
        WHERE journal = ?1 AND operation_id = ?2 || ':' || CAST(?7 AS INTEGER))`, 'old-phone'))
      .bind(...batchBindings, body, note.sequence, note.id, note.first, note.text, note.created, note.edited, note.zone,
        hasRequestedBase, requestedBase));
  }
  const results = await db.batch<BatchRow>([...statements, storedBatch(db, batchBindings, liveBatch)]);
  return acknowledge(results.at(-1)?.results[0], batch.number, body);
}

async function readLiveEvent(db: D1Database, session: string, batch: Batch) {
  const row = await db.prepare(`SELECT request_body FROM staged_text_batches WHERE session_id = ?1 AND batch_number = ?2`)
    .bind(session, batch.number - 1).first<{ request_body: string }>();
  return assembleEvent(batch, row?.request_body, async () => {
    const start = await db.prepare(`SELECT min(batch_number) AS first FROM staged_text_batches
      WHERE session_id = ?1 AND batch_number < ?2 AND json_extract(request_body, '$.sequence') = ?3`)
      .bind(session, batch.number, batch.sequence).first<{ first: number }>();
    if (!start) return null;
    return { first: start.first, parts: await readMigrationParts(db, session, start.first, batch.number - 1) };
  });
}

export async function assembleEvent(batch: Batch, body: string | undefined,
  fragments: () => Promise<{first:number; parts:string[]} | null>) {
  const previous = body ? parseBatch(body, 'live') : null;
  if (!previous && batch.number !== 1) return null;
  const continued = previous && !previous.final;
  if (batch.sequence !== (previous?.sequence ?? 0) + (continued ? 0 : 1)) return null;
  if (continued) {
    if (previous.part === null || batch.noteId !== previous.noteId || batch.offset !== previous.offset + previous.part.length ||
        batch.baseRevision !== previous.baseRevision) return null;
  } else if (batch.offset !== 0) return null;
  if (!batch.final) return {};

  let first = batch.number;
  let payload = batch.part;
  if (continued) {
    const start = await fragments();
    if (!start || payload === null) return null;
    first = start.first;
    const parts = start.parts;
    parts.push(payload);
    payload = parts.join('');
  }
  const note = summarize(payload, batch.noteId, batch.sequence, first, batch.number);
  return note ? { note } : null;
}

async function reconcile(request: Request, db: D1Database, bindings: Bindings) {
  if (Number(request.headers.get('Content-Length')) > 256) return error('invalid_receipt', 400);
  const body = await request.text();
  const receipt = receiptSchema.safeParse(body.length <= 256 ? parseJson(body) : null);
  if (!receipt.success) return error('invalid_receipt', 400);
  const rolledBack = `${sessionAuth} AND EXISTS (
    SELECT 1 FROM migration_fixture_finishes f JOIN migration_fixture_activation a USING (session_id)
    WHERE f.session_id = ?2 AND f.state = 'rolled_back' AND a.journal = ?1
      AND a.original_phone_removed_at_ms IS NULL AND a.through_batch < ?5
  )`;
  const { number, digest: expected } = receipt.data;
  const batchBindings = [...bindings, number] as const;
  const [finish, stored] = await db.batch<{ authorized: number; removed: number; through: number | null } | BatchRow>([
    db.prepare(`SELECT ${sessionAuth} AS authorized, ${removed} AS removed,
      (SELECT through_batch FROM migration_fixture_finishes WHERE session_id = ?2 AND ${rolledBack}) AS through`)
      .bind(...batchBindings),
    storedBatch(db, batchBindings, rolledBack),
  ]);
  const outcome = finish?.results[0] as { authorized: number; removed: number; through: number | null } | undefined;
  if (!outcome || !stored) throw new Error('Live batch reconciliation is incomplete');
  if (!outcome.authorized) return error('unauthorized', 401);
  if (outcome.removed) return error('device_removed', 401);
  if (outcome.through === null) return error('finish_conflict', 409);
  if (number > outcome.through) return reply({ committed: false });
  const row = stored.results[0] as BatchRow | undefined;
  if (!row || await digest(row.request_body) !== expected) return error('different_retry', 409);
  return acknowledge(row, number, row.request_body);
}

function storedBatch(db: D1Database, bindings: readonly [...Bindings, number], gate: string) {
  return db.prepare(`SELECT b.request_body, json_extract(b.request_body, '$.final') AS final,
      o.accepted, o.result_revision, o.deleted_revision
    FROM staged_text_batches b LEFT JOIN operations o ON o.journal = ?1
      AND o.operation_id = b.session_id || ':' || CAST(json_extract(b.request_body, '$.sequence') AS INTEGER)
      AND json_extract(b.request_body, '$.final') = 1
    WHERE b.session_id = ?2 AND b.batch_number = ?5 AND (${gate})`).bind(...bindings);
}

export function acknowledge(row: BatchRow | undefined, number: number, body: string) {
  if (!row) return error('unexpected_batch', 409);
  if (row.request_body !== body) return error('different_retry', 409);
  if (row.final === 1 && row.accepted === null) return error('unexpected_batch', 409);
  if (row.deleted_revision !== null) return reply({ acknowledged: number, deletedRevision: row.deleted_revision });
  if (row.accepted === 0) return reply({ acknowledged: number, conflictRevision: row.result_revision });
  return reply({ acknowledged: number });
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return reply({ error: code }, status);
}
