import { z } from 'zod';
import access from './index';
import { fixtureJournal as journal, migrationNoteId } from './fixture-journal';
import { legacyState } from './legacy-copy-cutover';

type Env = Parameters<typeof access.fetch>[1] & { STAGE: D1Database; MIGRATION_STAGE_KEY?: string };
const prefix = '/v1/staging-fixture';
const protocol = 'staged-text-v1';
const keyPattern = /^[a-f0-9]{64}$/;
const maxPartLength = 16 * 1024;
const maxBodyBytes = 128 * 1024;
const encoder = new TextEncoder();
const batchSchema = z.strictObject({
  number: z.int().positive(),
  sequence: z.int().positive(),
  noteId: z.string().regex(migrationNoteId),
  offset: z.int().nonnegative(),
  part: z.string().min(1).max(maxPartLength).nullable(),
  final: z.boolean(),
}).refine((value) => value.part !== null || (value.final && value.offset === 0));
const checkpointSchema = z.strictObject({
  through: z.int().nonnegative(),
  sequence: z.int().nonnegative(),
  manifest: z.string().regex(keyPattern),
});
const noteSchema = z.strictObject({
  id: z.string().regex(migrationNoteId),
  text: z.string(),
  formatting: z.string(),
  created_at_ms: z.int().nonnegative(),
  updated_at_ms: z.int().nonnegative(),
  legacy_saved_time: z.boolean(),
  zone_id_at_capture: z.string().min(1),
  history: z.array(z.strictObject({
    sequence: z.int().positive(),
    group_id: z.int().positive(),
    at_ms: z.int().nonnegative(),
    kind: z.enum(['baseline', 'insert', 'delete', 'replace']),
    offset_utf16: z.int().nonnegative(),
    removed: z.string(),
    inserted: z.string(),
    gap_ms: z.int().positive().nullable(),
  })),
});
type Batch = z.infer<typeof batchSchema>;
type Checkpoint = z.infer<typeof checkpointSchema>;
type Activation = Checkpoint & { session_id: string; cursor: string; active: number };
type StageState = { tail: number; generation: number };
type BatchRow = { batch_number: number; request_body: string; deleted_revision?: number | null };

export default {
  async fetch(request, env, ctx) {
    const { pathname, searchParams, origin } = new URL(request.url);
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      return access.fetch(request, { ...env, SYNC: env.STAGE, MIGRATION_ACTIVATION_FIXTURE: true }, ctx);
    }
    const key = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const expectedKey = env.MIGRATION_STAGE_KEY ?? '';
    if (origin !== env.PUBLIC_ORIGIN || !key || !keyPattern.test(expectedKey) ||
      !crypto.subtle.timingSafeEqual(encoder.encode(key), encoder.encode(expectedKey))) {
      return error('unauthorized', 401);
    }
    if (pathname === prefix && request.method === 'GET') return reply({ protocol });
    const [session, operation, extra] = pathname.slice(prefix.length + 1).split('/');
    if (extra !== undefined || !z.uuid().safeParse(session).success) return error('not_found', 404);
    if (request.method === 'POST' && (operation === 'batches' || operation === 'live-batches')) {
      return writeBatch(env.STAGE, session, request, operation === 'live-batches');
    }
    if (operation === 'checkpoint' && request.method === 'GET') {
      const through = searchParams.get('through');
      if (through === null || !/^\d+$/.test(through) || !Number.isSafeInteger(Number(through))) {
        return error('invalid_checkpoint', 400);
      }
      const stage = await readStage(env.STAGE, session, Number(through));
      return stage ? reply(stage.checkpoint) : error('inconsistent_stage', 409);
    }
    if (operation === 'activation') {
      if (request.method === 'GET') return activationStatus(await readActivation(env.STAGE), session);
      if (request.method === 'POST') return activate(env, session, request);
    }
    return error('not_found', 404);
  },
} satisfies ExportedHandler<Env>;

async function writeBatch(db: D1Database, session: string, request: Request, live: boolean) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return error('batch_size', 413);
  const body = await request.text();
  if (encoder.encode(body).length > maxBodyBytes) return error('batch_size', 413);
  const batch = parseBatch(body);
  if (!batch) return error('invalid_batch', 400);
  const prior = await storedBatch(db, session, batch.number).first<BatchRow>();
  const activation = await readActivation(db);
  if (live ? activation?.session_id !== session || !activation.active || batch.number <= activation.through : activation !== null) {
    return error('stage_closed', 409);
  }
  if (prior) return acknowledge(prior, batch.number, body);
  if (live && !(await validLiveBatch(db, session, batch))) return error('unexpected_batch', 409);

  // The chosen route is enforced inside the commit. A stage request racing confirmation
  // cannot append to the sealed prefix or enter the accepted journal.
  const gate = live ? 'EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = ?1 AND active = 1)'
    : 'NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?4)';
  const statements = [db.prepare(`INSERT INTO staged_text_batches (session_id, batch_number, request_body)
      SELECT ?1, ?2, ?3 WHERE ?2 = coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0) + 1
        AND (${gate}) AND ?4 = '${journal}'
      ON CONFLICT (session_id, batch_number) DO NOTHING`).bind(session, batch.number, body, journal)];
  if (live && batch.final) {
    statements.push(db.prepare(acceptedWrites(`
      SELECT e.* FROM migration_fixture_events e
      JOIN staged_text_batches b ON b.session_id = e.session_id AND b.batch_number = e.through_batch
      WHERE e.session_id = ?2 AND e.through_batch = ?3 AND b.request_body = ?4 AND e.complete = 1`))
      .bind(journal, session, batch.number, body));
  }
  const results = await db.batch<BatchRow>([...statements, storedBatch(db, session, batch.number)]);
  return acknowledge(results.at(-1)?.results[0], batch.number, body);
}

function storedBatch(db: D1Database, session: string, number: number) {
  return db.prepare(`SELECT b.batch_number, b.request_body, o.deleted_revision
    FROM staged_text_batches b LEFT JOIN operations o ON o.journal = ?3
      AND o.operation_id = b.session_id || ':' || json_extract(b.request_body, '$.sequence')
      AND json_extract(b.request_body, '$.final') = 1
    WHERE b.session_id = ?1 AND b.batch_number = ?2`).bind(session, number, journal);
}

function acknowledge(stored: BatchRow | undefined, number: number, body: string) {
  if (!stored) return error('unexpected_batch', 409);
  if (stored.request_body !== body) return error('different_retry', 409);
  return reply({ acknowledged: number, ...(stored.deleted_revision == null ? {} : { deletedRevision: stored.deleted_revision }) });
}

async function validLiveBatch(db: D1Database, session: string, batch: Batch) {
  const prior = await storedBatch(db, session, batch.number - 1).first<BatchRow>();
  const previous = prior && parseBatch(prior.request_body);
  if (!previous && batch.number !== 1) return false;
  const continued = previous && !previous.final;
  if (batch.sequence !== (previous?.sequence ?? 0) + (continued ? 0 : 1)) return false;
  if (continued) {
    if (batch.noteId !== previous.noteId || batch.offset !== previous.offset + previous.part!.length) return false;
  } else if (batch.offset !== 0) return false;
  if (!batch.final || batch.part === null) return true;
  if (!continued) return validNote(batch.part, batch.noteId);

  const prefix = await db.prepare(`SELECT group_concat(json_extract(request_body, '$.part'), '' ORDER BY batch_number) AS payload
    FROM staged_text_batches WHERE session_id = ? AND json_extract(request_body, '$.sequence') = ? AND batch_number < ?`)
    .bind(session, batch.sequence, batch.number).first<{ payload: string | null }>();
  return prefix?.payload != null && validNote(prefix.payload + batch.part, batch.noteId);
}

async function readStage(db: D1Database, session: string, through: number, activation = false) {
  const state = await db.prepare(`SELECT
    coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0) AS tail,
    coalesce((SELECT generation FROM staged_text_versions WHERE session_id = ?1), 0) AS generation`)
    .bind(session).first<StageState>();
  if (!state || state.tail < through || (activation && state.tail !== through)) return null;
  const latest = new Map<string, string | null>();
  const parts: string[] = [];
  let currentId: string | undefined;
  let offset = 0;
  let sequence = 0;
  let number = 0;
  while (number < through) {
    const { results } = await db.prepare(`SELECT batch_number, request_body FROM staged_text_batches
      WHERE session_id = ? AND batch_number > ? AND batch_number <= ? ORDER BY batch_number LIMIT 16`)
      .bind(session, number, through).all<BatchRow>();
    if (!results.length) return null;
    for (const row of results) {
      const batch = parseBatch(row.request_body);
      if (!batch || row.batch_number !== ++number || batch.number !== number || batch.sequence !== sequence + 1 ||
          batch.offset !== offset || (currentId !== undefined && currentId !== batch.noteId)) return null;
      if (batch.part !== null) parts.push(batch.part);
      if (!batch.final) {
        currentId = batch.noteId;
        offset += batch.part!.length;
        continue;
      }
      const payload = batch.part === null ? null : parts.join('');
      if (payload !== null && !validNote(payload, batch.noteId, activation)) return null;
      latest.set(batch.noteId, payload);
      parts.length = 0;
      currentId = undefined;
      offset = 0;
      sequence++;
    }
  }
  if (currentId !== undefined) return null;
  const lines = await Promise.all([...latest.keys()].sort().map(async (id) => {
    const note = latest.get(id)!;
    return note === null ? `deleted ${id}\n` : `note ${id} ${await digest(note)}\n`;
  }));
  return {
    generation: state.generation,
    checkpoint: { through, sequence, manifest: await digest(`${protocol}\n${lines.join('')}`) },
  };
}

function validNote(payload: string, id: string, strict = true) {
  const note = parseJson(payload);
  if (!strict) return note?.id === id;
  const parsed = noteSchema.safeParse(note);
  return parsed.success && parsed.data.id === id;
}

function parseBatch(body: string) {
  const parsed = batchSchema.safeParse(parseJson(body));
  return parsed.success ? parsed.data : null;
}

function parseJson(body: string) {
  try { return JSON.parse(body); } catch { return null; }
}

function readActivation(db: D1Database) {
  return db.prepare(`SELECT session_id, through_batch AS through, through_event AS sequence, manifest, cursor, active
    FROM migration_fixture_activation WHERE journal = ?`).bind(journal).first<Activation>();
}

function activationStatus(activation: Activation | null, session: string) {
  if (!activation || activation.session_id !== session) return reply({ state: 'staged' });
  return reply({
    state: activation.active ? 'active' : 'prepared',
    through: activation.through,
    sequence: activation.sequence,
    manifest: activation.manifest,
    cursor: activation.active ? activation.cursor : null,
  });
}

function sameCheckpoint(a: Checkpoint, b: Checkpoint) {
  return a.through === b.through && a.sequence === b.sequence && a.manifest === b.manifest;
}

async function activate(env: Env, session: string, request: Request) {
  if (Number(request.headers.get('Content-Length')) > 512) return error('invalid_checkpoint', 400);
  const body = await request.text();
  const checked = checkpointSchema.safeParse(body.length <= 512 ? parseJson(body) : null);
  if (!checked.success) return error('invalid_checkpoint', 400);
  const expected = checked.data;
  const db = env.STAGE;
  let intent = await readActivation(db);
  if (!intent) {
    const stage = await readStage(db, session, expected.through, true);
    if (!stage || !sameCheckpoint(expected, stage.checkpoint)) return error('checkpoint_changed', 409);

    // Check the generation in the write transaction. Any staged insert, update or deletion since
    // we started reading invalidates the proof. A successful insert seals that exact prefix.
    const emptyJournal = 'NOT EXISTS (SELECT 1 FROM operations WHERE journal = ?1) AND NOT EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1)';
    await db.prepare(`INSERT INTO migration_fixture_activation (journal, session_id, through_batch, through_event, manifest, cursor)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6
      WHERE coalesce((SELECT generation FROM staged_text_versions WHERE session_id = ?2), 0) = ?7 AND ${emptyJournal}
      ON CONFLICT (journal) DO NOTHING`)
      .bind(journal, session, expected.through, expected.sequence, expected.manifest, crypto.randomUUID(), stage.generation).run();
    intent = await readActivation(db);
    if (!intent) return error('checkpoint_changed', 409);
  }
  if (intent.session_id !== session || !sameCheckpoint(expected, intent)) return error('activation_conflict', 409);
  if (intent.active) return activationStatus(intent, session);

  // NOTES and the stage DB have independent transactions. The sealed intent survives interruption
  // before or after this monotonic fence. Retrying completes the same activation, never another one.
  const [, closed] = await env.NOTES.batch<{ suspended: number }>([
    env.NOTES.prepare('UPDATE synced_fixture_legacy_state SET suspended = 1 WHERE id = 1 AND suspended = 0'),
    legacyState(env.NOTES),
  ]);
  if (closed.results[0]?.suspended !== 1) return error('legacy_fence_unavailable', 503);

  await db.batch([
    db.prepare(acceptedWrites(`SELECT * FROM (
        SELECT e.*, row_number() OVER (PARTITION BY e.note_id ORDER BY e.event_number DESC) AS position
        FROM migration_fixture_events e JOIN migration_fixture_activation a ON a.session_id = e.session_id
        WHERE a.journal = ?1 AND a.active = 0 AND e.event_number <= a.through_event
      ) WHERE position = 1`)).bind(journal),
    db.prepare(`INSERT INTO fixture_feed_floor (journal, sequence, cursor)
      SELECT a.journal, coalesce((SELECT max(sequence) FROM operations WHERE journal = a.journal), 0), a.cursor
      FROM migration_fixture_activation a WHERE a.journal = ? AND a.active = 0`).bind(journal),
    db.prepare(`DELETE FROM fixture_feed WHERE journal = ? AND EXISTS (
      SELECT 1 FROM migration_fixture_activation a WHERE a.journal = fixture_feed.journal AND a.active = 0
    )`).bind(journal),
    db.prepare(`INSERT INTO synced_fixture_journals (journal, active) VALUES (?, 1)
      ON CONFLICT (journal) DO UPDATE SET active = 1`).bind(journal),
    db.prepare('UPDATE migration_fixture_activation SET active = 1 WHERE journal = ?').bind(journal),
  ]);
  return activationStatus({ ...intent, active: 1 }, session);
}

function acceptedWrites(events: string) {
  return `WITH incoming AS (${events}),
    versions AS (
      SELECT i.*, (SELECT max(o.result_revision) FROM operations o
        WHERE o.journal = ?1 AND o.note_id = i.note_id AND o.accepted = 1) AS previous,
        (SELECT r.revision FROM retired_notes r WHERE r.journal = ?1 AND r.note_id = i.note_id) AS retired
      FROM incoming i
    )
    INSERT INTO operations (journal, note_id, operation_id, client, base_revision, incoming_text,
      accepted, result_revision, result_text, cursor, operation_kind, created_at_ms, edited_at_ms,
      capture_zone, migration_payload, deleted_revision)
    SELECT ?1, note_id, session_id || ':' || event_number, 'migration', previous,
      coalesce(json_extract(payload, '$.text'), ''), retired IS NULL,
      CASE WHEN retired IS NULL THEN coalesce(previous, 0) + 1 ELSE retired END,
      CASE WHEN retired IS NULL THEN coalesce(json_extract(payload, '$.text'), '') END,
      CASE WHEN retired IS NULL THEN
        printf('%s-%s-4%s-8%s-%s', lower(hex(randomblob(4))), lower(hex(randomblob(2))),
          substr(lower(hex(randomblob(2))), 1, 3), substr(lower(hex(randomblob(2))), 1, 3), lower(hex(randomblob(6)))) END,
      CASE WHEN payload IS NULL THEN 'delete' ELSE 'save' END,
      json_extract(payload, '$.created_at_ms'),
      CASE WHEN json_extract(payload, '$.legacy_saved_time') = 0 THEN json_extract(payload, '$.updated_at_ms') END,
      json_extract(payload, '$.zone_id_at_capture'), payload, retired
    FROM versions WHERE true ORDER BY event_number
    ON CONFLICT (journal, operation_id) DO NOTHING`;
}

async function digest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return reply({ error: code }, status);
}
