import { z } from 'zod';
import access from './query-fixture';
import { fixtureJournal as journal } from './fixture-journal';
import { acceptedChangesPage, readAcceptedSnapshot } from './fixture-sync';
import { readMigrationParts } from './migration-payload';
import { closeLegacyCopies } from './legacy-copy-cutover';
import { acceptedWrites } from './migration-accepted-writes';
import { activationState, promoteActivation, sameCheckpoint, sealActivation, selectActivation, type Activation } from './migration-activation';
import { manageSyncedDevices } from './replacement-device-management';
import { authenticateInstallation, enrollment, enrollmentError, enrollmentReply, readInstallation, replacementPath, type Installation } from './replacement-enrollment';
import { checkpointSchema, digest, maxBodyBytes, parseBatch, parseJson, protocol, readStage, summarize,
  type Batch, type StageNote } from './staging-protocol';

type Env = Parameters<typeof access.fetch>[1] & { STAGE: D1Database; MIGRATION_STAGE_KEY?: string };
const prefix = '/v1/staging-fixture';
const keyPattern = /^[a-f0-9]{64}$/;
const conflictReceiptsHeader = 'X-Migration-Conflict-Receipts';
const encoder = new TextEncoder();
const receiptSchema = z.strictObject({ number: z.int().positive(), digest: z.string().regex(keyPattern) });
type Finish = { state: 'cancelled' | 'rolled_back'; through: number; cursor: string | null };
type BatchRow = {
  batch_number: number;
  request_body: string;
  deleted_revision: number | null;
  accepted: number | null;
  result_revision: number | null;
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, searchParams, origin } = url;
    if (pathname.startsWith(`${replacementPath}/`)) {
      const requestOrigin = request.headers.get('Origin');
      if (origin !== env.PUBLIC_ORIGIN || (requestOrigin && requestOrigin !== origin)) {
        return enrollmentError('invalid_origin', 403);
      }
      const path = pathname.slice(replacementPath.length);
      if (path === '/devices') return manageSyncedDevices(request, url, env.STAGE, env.OWNER_ACCESS_CODE);
      const flow = await enrollment(request, url, env, path);
      if (flow) return flow;
      const installation = await authenticateInstallation(request, env.STAGE);
      if (!installation) return enrollmentError('unauthorized', 401);
      if (installation.removedAtMs !== null) return enrollmentError('device_removed', 401);
      if (request.method === 'GET' && path === '/journal') {
        return enrollmentReply({ journalId: installation.journalId, installationId: installation.installationId });
      }
      if (request.method === 'GET' && (path === '/snapshot' || path === '/changes')) {
        const response = path === '/snapshot'
          ? await replacementSnapshot(env.STAGE, installation.journalId)
          : await acceptedChangesPage(url, env.STAGE, true);
        // A rollback or owner removal can fence this installation while immutable fragments are being read.
        return await installationFence(env.STAGE, installation) ?? response;
      }
      if (request.method === 'POST' && path === '/live-batches') {
        return writeBatch(env.STAGE, installation.streamId, request, true, installation);
      }
      return enrollmentError('not_found', 404);
    }
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      return access.fetch(request, { ...env, SYNC: env.STAGE, MIGRATION_ACTIVATION_FIXTURE: true }, ctx);
    }
    const key = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const expectedKey = env.MIGRATION_STAGE_KEY ?? '';
    if (origin !== env.PUBLIC_ORIGIN || !key || !keyPattern.test(expectedKey) ||
      [env.OWNER_ACCESS_CODE, env.FIXTURE_KEY_A, env.FIXTURE_KEY_B].includes(expectedKey) ||
      !crypto.subtle.timingSafeEqual(encoder.encode(key), encoder.encode(expectedKey))) {
      return error('unauthorized', 401);
    }
    if (await originalPhoneRemoved(env.STAGE)) return error('device_removed', 401);
    if (pathname === prefix && request.method === 'GET') return reply({ protocol });
    const [session, operation, extra] = pathname.slice(prefix.length + 1).split('/');
    if (extra !== undefined || !z.uuid().safeParse(session).success) return error('not_found', 404);
    if (operation === 'finish' && request.method === 'GET') {
      const outcome = await readFinish(env.STAGE, session).first<Finish>();
      return await originalPhoneRemoved(env.STAGE) ? error('device_removed', 401) : finishStatus(outcome);
    }
    if (request.method === 'POST' && (operation === 'cancel' || operation === 'rollback')) {
      const response = await finish(env.STAGE, session, operation);
      return await originalPhoneRemoved(env.STAGE) ? error('device_removed', 401) : response;
    }
    if (operation === 'reconcile' && request.method === 'POST') {
      const response = await reconcile(env.STAGE, session, request);
      return await originalPhoneRemoved(env.STAGE) ? error('device_removed', 401) : response;
    }
    if (await readFinish(env.STAGE, session).first()) return error('stage_closed', 409);
    if (request.method === 'GET' && (operation === 'snapshot' || operation === 'changes')) {
      const closed = await originalPhoneReadFence(env.STAGE, session);
      if (closed) return closed;
      const response = operation === 'snapshot'
        ? reply(await readAcceptedSnapshot(env.STAGE, true)) : await acceptedChangesPage(url, env.STAGE, true);
      return await originalPhoneReadFence(env.STAGE, session) ?? response;
    }
    if (request.method === 'POST' && (operation === 'batches' || operation === 'live-batches')) {
      return writeBatch(env.STAGE, session, request, operation === 'live-batches');
    }
    if (operation === 'checkpoint' && request.method === 'GET') {
      const through = searchParams.get('through');
      if (through === null || !/^\d+$/.test(through) || !Number.isSafeInteger(Number(through))) {
        return error('invalid_checkpoint', 400);
      }
      const stage = await readStage(env.STAGE, session, Number(through));
      if (await originalPhoneRemoved(env.STAGE)) return error('device_removed', 401);
      return stage ? reply(stage.checkpoint) : error('inconsistent_stage', 409);
    }
    if (operation === 'activation') {
      const response = request.method === 'GET' ? await currentActivationStatus(env.STAGE, session)
        : request.method === 'POST' ? await activate(env, session, request) : error('not_found', 404);
      return await originalPhoneRemoved(env.STAGE) ? error('device_removed', 401) : response;
    }
    return error('not_found', 404);
  },
} satisfies ExportedHandler<Env>;

async function installationFence(db: D1Database, installation: Installation) {
  const current = await readInstallation(db, installation.credentialHash);
  if (!current) return enrollmentError('unauthorized', 401);
  return current.removedAtMs === null ? null : enrollmentError('device_removed', 401);
}

async function originalPhoneRemoved(db: D1Database) {
  return Boolean(await db.prepare(`SELECT 1 FROM migration_fixture_activation
    WHERE journal = ? AND original_phone_removed_at_ms IS NOT NULL`).bind(journal).first());
}

async function originalPhoneReadFence(db: D1Database, session: string) {
  const state = await db.prepare(`SELECT a.original_phone_removed_at_ms AS removedAtMs
    FROM migration_fixture_activation a JOIN synced_fixture_journals j USING (journal)
    WHERE a.journal = ?1 AND a.session_id = ?2 AND a.active = 1 AND j.active = 1`)
    .bind(journal, session).first<{ removedAtMs: number | null }>();
  if (!state) return error('journal_unavailable', 404);
  return state.removedAtMs === null ? null : error('device_removed', 401);
}

async function replacementSnapshot(db: D1Database, journalId: string) {
  const snapshot = await readAcceptedSnapshot(db, true);
  if (snapshot.notes.some((note) => !('migration' in note) ||
    note.migration?.id !== note.noteId || note.migration?.text !== note.text)) {
    return enrollmentError('snapshot_unverified', 409);
  }
  const payload = JSON.stringify({ journalId, ...snapshot });
  return enrollmentReply({ digest: await digest(payload), payload });
}

async function writeBatch(db: D1Database, session: string, request: Request, live: boolean, installation?: Installation) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return error('batch_size', 413);
  const body = await request.text();
  if (encoder.encode(body).length > maxBodyBytes) return error('batch_size', 413);
  const batch = parseBatch(body, installation !== undefined);
  if (!batch) return error('invalid_batch', 400);
  const receipt = {
    conflicts: installation !== undefined || request.headers.get(conflictReceiptsHeader) === '1',
    acceptedRevision: installation !== undefined && batch.final,
  };
  const prior = await storedBatch(db, session, batch.number).first<BatchRow>();
  if (!installation) {
    const activation = await readActivation(db);
    const stageClosed = live
      ? activation?.session_id !== session || !activation.active || batch.number <= activation.through
      : activation !== null;
    if (stageClosed) return error('stage_closed', 409);
  }
  if (prior) {
    const fence = installation ? await installationFence(db, installation)
      : await originalPhoneRemoved(db) ? error('device_removed', 401) : null;
    return fence ?? acknowledge(prior, batch.number, body, receipt);
  }
  const event = live ? await liveEvent(db, session, batch, Boolean(installation)) : null;
  if (live && !event) return error('unexpected_batch', 409);

  // The chosen route is enforced inside the commit. A stage request racing confirmation
  // cannot append to the sealed prefix or enter the accepted journal.
  const gate = installation
    ? `EXISTS (SELECT 1 FROM replacement_installations i JOIN synced_fixture_journals j USING (journal)
      WHERE i.journal = ?4 AND i.stream_id = ?1 AND i.credential_hash = ?5 AND i.removed_at_ms IS NULL AND j.active = 1)`
    : live
    ? `EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?4 AND session_id = ?1 AND active = 1
      AND original_phone_removed_at_ms IS NULL)`
    : 'NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?4)';
  const statements = [db.prepare(`INSERT INTO staged_text_batches (session_id, batch_number, request_body)
      SELECT ?1, ?2, ?3 WHERE ?2 = coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0) + 1
        AND (${gate})
        AND NOT EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?1)
        AND NOT EXISTS (SELECT 1 FROM staged_text_batches WHERE session_id = ?1 AND batch_number = ?2)
      ON CONFLICT (session_id, batch_number) DO NOTHING`)
    .bind(session, batch.number, body, journal, ...(installation ? [installation.credentialHash] : []))];
  if (event?.note) {
    const note = event.note;
    statements.push(db.prepare(acceptedWrites(`
      SELECT ?2 AS session_id, CAST(?3 AS INTEGER) AS event_number, ?4 AS note_id, ?5 AS first_batch,
        ?6 AS last_batch, ?7 AS text, ?8 AS created_at_ms, ?9 AS edited_at_ms, ?10 AS capture_zone,
        ?12 AS requested_base
      WHERE EXISTS (SELECT 1 FROM staged_text_batches WHERE session_id = ?2 AND batch_number = ?6 AND request_body = ?11)
      AND NOT EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2)
      AND NOT EXISTS (SELECT 1 FROM operations WHERE journal = ?1 AND operation_id = ?2 || ':' || CAST(?3 AS INTEGER))`,
      installation ? 'replacement' : 'old-phone'))
      .bind(journal, session, note.sequence, note.id, note.first, note.last, note.text, note.created, note.edited, note.zone,
        body, batch.baseRevision ?? null));
  }
  const results = await db.batch<BatchRow>([...statements, storedBatch(db, session, batch.number)]);
  const fence = installation ? await installationFence(db, installation)
    : await originalPhoneRemoved(db) ? error('device_removed', 401) : null;
  return fence ?? acknowledge(results.at(-1)?.results[0], batch.number, body, receipt);
}

function readFinish(db: D1Database, session: string) {
  return db.prepare('SELECT state, through_batch AS through, cursor FROM migration_fixture_finishes WHERE session_id = ?')
    .bind(session);
}

function finishStatus(outcome: Finish | null) {
  if (!outcome) return reply({ state: 'open' });
  if (outcome.state === 'cancelled') return reply({ state: outcome.state });
  return reply(outcome);
}

async function finish(db: D1Database, session: string, operation: 'cancel' | 'rollback') {
  const originalCanCancel = `NOT EXISTS (SELECT 1 FROM migration_fixture_activation
    WHERE journal = ?2 AND original_phone_removed_at_ms IS NOT NULL)`;
  const statements = operation === 'cancel' ? [
    db.prepare(`INSERT INTO migration_fixture_finishes (session_id, state, through_batch)
      SELECT ?1, 'cancelled', 0 WHERE NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = ?1)
        AND ${originalCanCancel} ON CONFLICT (session_id) DO NOTHING`).bind(session, journal),
    db.prepare(`DELETE FROM staged_text_batches WHERE session_id = ?1 AND EXISTS (
      SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?1 AND state = 'cancelled'
    ) AND ${originalCanCancel}`).bind(session, journal),
    db.prepare(`DELETE FROM staged_text_versions WHERE session_id = ?1 AND EXISTS (
      SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?1 AND state = 'cancelled'
    ) AND ${originalCanCancel}`).bind(session, journal),
  ] : [
    db.prepare(`INSERT INTO migration_fixture_finishes (session_id, state, through_batch, cursor)
      SELECT ?1, 'rolled_back', coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0),
        coalesce((SELECT cursor FROM fixture_feed WHERE journal = ?2 ORDER BY sequence DESC LIMIT 1), cursor)
      FROM migration_fixture_activation WHERE journal = ?2 AND session_id = ?1 AND active = 1 AND original_phone_removed_at_ms IS NULL
      ON CONFLICT (session_id) DO NOTHING`).bind(session, journal),
    db.prepare(`UPDATE synced_fixture_journals SET active = 0 WHERE journal = ?2 AND EXISTS (
      SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?1 AND state = 'rolled_back'
    )`).bind(session, journal),
  ];
  // Receipt, fence, and stage cleanup share one transaction with competing writes and activation.
  const results = await db.batch<Finish>([...statements, readFinish(db, session)]);
  const result = results.at(-1)?.results[0];
  if (result?.state !== (operation === 'cancel' ? 'cancelled' : 'rolled_back')) return error('finish_conflict', 409);
  return finishStatus(result);
}

async function reconcile(db: D1Database, session: string, request: Request) {
  if (Number(request.headers.get('Content-Length')) > 256) return error('invalid_receipt', 400);
  const body = await request.text();
  const receipt = receiptSchema.safeParse(body.length <= 256 ? parseJson(body) : null);
  if (!receipt.success) return error('invalid_receipt', 400);
  const outcome = await readFinish(db, session).first<Finish>();
  if (outcome?.state !== 'rolled_back') return error('finish_conflict', 409);
  const { number, digest: expected } = receipt.data;
  if (number > outcome.through) return reply({ committed: false });
  const row = await storedBatch(db, session, number).first<BatchRow>();
  if (!row || await digest(row.request_body) !== expected) return error('different_retry', 409);
  const conflicts = request.headers.get(conflictReceiptsHeader) === '1';
  if (!conflicts && row.accepted === 0 && row.deleted_revision === null) return reply({ committed: false });
  return acknowledge(row, number, row.request_body, { conflicts });
}

function storedBatch(db: D1Database, session: string, number: number) {
  return db.prepare(`SELECT b.batch_number, b.request_body, o.deleted_revision, o.accepted, o.result_revision
    FROM staged_text_batches b LEFT JOIN operations o ON o.journal = ?3
      AND o.operation_id = b.session_id || ':' || CAST(json_extract(b.request_body, '$.sequence') AS INTEGER)
      AND json_extract(b.request_body, '$.final') = 1
    WHERE b.session_id = ?1 AND b.batch_number = ?2`).bind(session, number, journal);
}

function acknowledge(stored: BatchRow | undefined, acknowledged: number, body: string,
  { conflicts, acceptedRevision }: { conflicts: boolean; acceptedRevision?: boolean }) {
  if (!stored) return error('unexpected_batch', 409);
  if (stored.request_body !== body) return error('different_retry', 409);
  if (stored.deleted_revision !== null) return reply({ acknowledged, deletedRevision: stored.deleted_revision });
  if (stored.accepted === 0) {
    return conflicts ? reply({ acknowledged, conflictRevision: stored.result_revision }) : error('live_conflict', 409);
  }
  if (acceptedRevision) {
    if (!stored.accepted) return error('unexpected_batch', 409);
    return reply({ acknowledged, acceptedRevision: stored.result_revision });
  }
  return reply({ acknowledged });
}

async function liveEvent(db: D1Database, session: string, batch: Batch, replacement: boolean): Promise<{ note?: StageNote } | null> {
  const prior = await storedBatch(db, session, batch.number - 1).first<BatchRow>();
  const previous = prior && parseBatch(prior.request_body, replacement);
  if (!previous && batch.number !== 1) return null;
  const continued = previous && !previous.final;
  if (batch.sequence !== (previous?.sequence ?? 0) + (continued ? 0 : 1)) return null;
  if (continued) {
    if (batch.noteId !== previous.noteId || batch.baseRevision !== previous.baseRevision ||
      batch.offset !== previous.offset + previous.part!.length) return null;
  } else if (batch.offset !== 0) return null;
  if (!batch.final) return {};

  let first = batch.number;
  let payload = batch.part;
  if (continued) {
    const beginning = await db.prepare(`SELECT min(batch_number) AS first FROM staged_text_batches
      WHERE session_id = ? AND json_extract(request_body, '$.sequence') = ? AND batch_number < ?`)
      .bind(session, batch.sequence, batch.number).first<{ first: number }>();
    if (!beginning || payload === null) return null;
    first = beginning.first;
    const parts = await readMigrationParts(db, session, first, batch.number - 1);
    parts.push(payload);
    payload = parts.join('');
  }
  const note = summarize(payload, batch.noteId, batch.sequence, first, batch.number);
  return note ? { note } : null;
}

function readActivation(db: D1Database) {
  return selectActivation(db, journal).first<Activation>();
}

async function currentActivationStatus(db: D1Database, session: string) {
  const [finish, active] = await db.batch([readFinish(db, session), selectActivation(db, journal)]);
  return finish.results.length > 0 ? error('stage_closed', 409)
    : reply(activationState((active.results[0] as Activation | undefined) ?? null, session));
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

    await sealActivation(db, journal, session, stage);
    intent = await readActivation(db);
    if (!intent) return error('checkpoint_changed', 409);
  }
  if (intent.session_id !== session || !sameCheckpoint(expected, intent)) return error('activation_conflict', 409);
  if (intent.active) return currentActivationStatus(db, session);

  // NOTES and the stage DB have independent transactions. The sealed intent survives interruption
  // before or after this monotonic fence. Retrying completes the same activation, never another one.
  if (!await closeLegacyCopies(env.NOTES)) return error('legacy_fence_unavailable', 503);
  await promoteActivation(db, journal, session);
  return currentActivationStatus(db, session);
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return reply({ error: code }, status);
}
