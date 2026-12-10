import { z } from 'zod';
import { readAcceptedChanges, readAcceptedSnapshot } from './accepted-journal';
import { encoder, matchesOwnerCode, ownerCodePattern as keyPattern, ownerId } from './owner-auth';
import { ownerPage, readOwnerForm } from './owner-forms';
import { checkpointSchema, digest, maxBodyBytes, parseBatch, parseJson, protocol, readStage } from './staging-protocol';
import { closeLegacyCopies } from './legacy-copy-cutover';
import { activationState, promoteActivation, sameCheckpoint, sealActivation, selectActivation, type Activation } from './migration-activation';
import { releaseSyncLifecycle } from './release-sync-lifecycle';

export const releaseStagingPath = '/v1/journal-staging';
const callback = 'io.github.twocoolchampion.activitylogger.staging://callback';
const uuid = z.uuid().regex(/^[a-f0-9-]+$/);
const key = z.string().regex(keyPattern);
const installation = z.strictObject({ installationId: uuid });
const redemption = installation.extend({ journalId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), approval: key, credential: key });
const databaseNow = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const inactive = `EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 0)
  AND NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?1)`;
const unused = `${inactive} AND NOT EXISTS (SELECT 1 FROM release_stage_installations WHERE journal = ?1)`;

const authorized = `EXISTS (SELECT 1 FROM release_stage_installations
  WHERE journal = ?1 AND session_id = ?2 AND credential_hash = ?3 AND owner = ?4)`;
const stageOpen = 'NOT EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2)';
const removed = `EXISTS (SELECT 1 FROM migration_fixture_activation
  WHERE journal = ?1 AND session_id = ?2 AND original_phone_removed_at_ms IS NOT NULL)`;
type Bindings = readonly [journal: string, session: string, credentialHash: string, owner: string];

export async function releaseStage(request: Request, db: D1Database, notes: D1Database, journal: string, ownerCode: string) {
  const url = new URL(request.url);
  const path = url.pathname.slice(releaseStagingPath.length);
  const owner = await ownerId(ownerCode);
  const browserId = /^\/browser\/([a-f0-9-]+)$/.exec(path)?.[1];
  if (browserId && uuid.safeParse(browserId).success) return signIn(request, url, db, journal, browserId, ownerCode, owner);

  const bearer = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!bearer || bearer === ownerCode) return error('unauthorized', 401);
  const hash = await digest(bearer);
  if (path === '/start' && request.method === 'POST') {
    const body = installation.safeParse(await readJson(request));
    if (!body.success) return error('invalid_request', 400);
    const id = crypto.randomUUID();
    await db.prepare(`DELETE FROM release_stage_requests WHERE expires_at_ms <= ${databaseNow}`).run();
    const pending = await db.prepare(`INSERT INTO release_stage_requests (journal, id, installation_id, attempt_hash, expires_at_ms)
      SELECT ?1, ?2, ?3, ?4, ${databaseNow} + 900000 WHERE ${unused}
      RETURNING expires_at_ms AS expiresAtMs`).bind(journal, id, body.data.installationId, hash).first<{ expiresAtMs: number }>();
    if (!pending) return error('journal_unavailable', 409);
    return reply({ requestId: id, journalId: journal, signInUrl: `${url.origin}${releaseStagingPath}/browser/${id}`, ...pending });
  }
  const [, id, pendingAction] = /^\/requests\/([a-f0-9-]+)\/(redeem|cancel)$/.exec(path) ?? [];
  if (id && request.method === 'POST' && uuid.safeParse(id).success) {
    const filter = `journal = ?1 AND id = ?2 AND attempt_hash = ?3 AND installation_id = ?4
      AND expires_at_ms > ${databaseNow}`;
    const input = await readJson(request);
    if (pendingAction === 'cancel') {
      const body = installation.safeParse(input);
      if (!body.success) return error('invalid_request', 400);
      const attempt = `journal = ?1 AND id = ?2 AND attempt_hash = ?3 AND installation_id = ?4`;
      const completed = `EXISTS (SELECT 1 FROM release_stage_installations
        WHERE journal = ?1 AND session_id = ?2 AND attempt_hash = ?3 AND installation_id = ?4)`;
      const emptyStage = `NOT EXISTS (SELECT 1 FROM staged_text_batches WHERE session_id = ?2)
        AND NOT EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = ?2)`;
      const identifiers = [journal, id, hash, body.data.installationId] as const;
      // Abandon an approved session if the local review became stale before
      // staging began. This transaction competes with the first private append.
      const [, , outcome] = await db.batch<{ state: string }>([
        db.prepare(`DELETE FROM release_stage_requests WHERE ${attempt} AND (NOT ${completed} OR ${emptyStage})`)
          .bind(...identifiers),
        db.prepare(`DELETE FROM release_stage_installations WHERE journal = ?1 AND session_id = ?2
          AND attempt_hash = ?3 AND installation_id = ?4 AND ${emptyStage}`).bind(...identifiers),
        db.prepare(`SELECT CASE WHEN ${completed} THEN 'enrollment_already_recorded'
          WHEN EXISTS (SELECT 1 FROM release_stage_requests WHERE journal = ?1 AND id = ?2)
          THEN 'request_unavailable' ELSE 'cancelled' END AS state`).bind(...identifiers),
      ]);
      const state = outcome?.results[0]?.state;
      if (state === undefined) throw new Error('Stage cancellation outcome is missing');
      return state === 'cancelled' ? reply({ canceled: true }) : error(state, 409);
    }
    const body = redemption.safeParse(input);
    if (!body.success || body.data.journalId !== journal || [ownerCode, bearer].includes(body.data.credential)
      || body.data.credential === body.data.approval) return error('invalid_request', 400);
    const [credential, approval] = await Promise.all([digest(body.data.credential), digest(body.data.approval)]);
    // One insertion consumes the approval and binds the private session to this installation.
    const result = await db.prepare(`INSERT INTO release_stage_installations (journal, installation_id, session_id, owner, attempt_hash, credential_hash)
      SELECT journal, installation_id, id, owner, attempt_hash, ?5 FROM release_stage_requests WHERE ${filter}
        AND owner = ?6 AND approval_hash = ?7 AND approval_expires_at_ms > ${databaseNow} AND ${unused}
      ON CONFLICT DO NOTHING`).bind(journal, id, hash, body.data.installationId, credential, owner, approval).run();
    return result.meta.changes ? reply({ journalId: journal, sessionId: id }) : error('invalid_approval', 409);
  }

  const [, session, action] = /^\/sessions\/([a-f0-9-]+)(?:\/(batches|checkpoint|activation|snapshot|changes|live-batches|finish|cancel|rollback|reconcile))?$/.exec(path) ?? [];
  if (!session || !uuid.safeParse(session).success) return error('not_found', 404);
  const bindings: Bindings = [journal, session, hash, owner];
  if (action === 'activation' || action === 'snapshot' || action === 'changes') {
    const permission = await db.prepare(`SELECT ${removed} AS removed WHERE ${authorized}`)
      .bind(...bindings).first<{ removed: number }>();
    if (!permission) return error('unauthorized', 401);
    if (permission.removed) return error('device_removed', 401);
    if ((action === 'snapshot' || action === 'changes') && request.method === 'GET') {
      return readActiveJournal(db, bindings, url, action);
    }
    if (action === 'activation' && request.method === 'GET') return releaseActivationStatus(db, bindings);
    if (action === 'activation' && request.method === 'POST') return activate(db, notes, request, bindings);
    return error('not_found', 404);
  }
  if (action && action !== 'batches' && action !== 'checkpoint') {
    return releaseSyncLifecycle(request, db, { journal, session, credentialHash: hash, owner }, action);
  }

  const gate = `${authorized} AND ${inactive} AND ${stageOpen}`;
  const permitted = await db.prepare(`SELECT 1 WHERE ${gate}`).bind(...bindings).first();
  if (!permitted) return error('unauthorized', 401);
  if (!action && request.method === 'GET') return reply({ protocol, journalId: journal, sessionId: session });
  if (action === 'batches' && request.method === 'POST') return writeBatch(db, request, gate, bindings);
  if (action === 'checkpoint' && request.method === 'GET') {
    const raw = url.searchParams.get('through');
    const through = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(through)) return error('invalid_checkpoint', 400);
    const result = await readStage(db, session, through, true);
    if (!await db.prepare(`SELECT 1 WHERE ${gate}`).bind(...bindings).first()) return error('unauthorized', 401);
    return result ? reply(result.checkpoint) : error('inconsistent_stage', 409);
  }
  return error('not_found', 404);
}

async function releaseActivationStatus(db: D1Database, bindings: Bindings) {
  const [journal, session] = bindings;
  const [permission, recorded] = await db.batch([
    db.prepare(`SELECT ${stageOpen} AS stage_open, ${removed} AS removed WHERE ${authorized}`).bind(...bindings),
    selectActivation(db, journal),
  ]);
  if (!permission || !recorded) throw new Error('Stage activation status batch is incomplete');
  const rights = permission.results[0] as { stage_open: number; removed: number } | undefined;
  if (!rights) return error('unauthorized', 401);
  if (rights.removed) return error('device_removed', 401);
  if (!rights.stage_open) return error('stage_closed', 409);
  return reply(activationState((recorded.results[0] as Activation | undefined) ?? null, session));
}

async function activate(db: D1Database, notes: D1Database, request: Request, bindings: Bindings) {
  const [journal, session, credentialHash, owner] = bindings;
  const checked = checkpointSchema.safeParse(await readJson(request, 512));
  if (!checked.success) return error('invalid_checkpoint', 400);
  const expected = checked.data;
  let intent = await selectActivation(db, journal).first<Activation>();
  if (!intent) {
    const stage = await readStage(db, session, expected.through, true);
    if (!stage || !sameCheckpoint(expected, stage.checkpoint)) return error('checkpoint_changed', 409);
    await sealActivation(db, journal, session, stage, { credentialHash, owner });
    intent = await selectActivation(db, journal).first<Activation>();
    if (!intent) return error('checkpoint_changed', 409);
  }
  if (intent.session_id !== session || !sameCheckpoint(expected, intent)) return error('activation_conflict', 409);
  if (!intent.active) {
    // The seal survives an interrupted NOTES fence or journal promotion. A retry
    // resumes the same confirmation, and GET never advances a prepared intent.
    if (!await closeLegacyCopies(notes)) return error('legacy_fence_unavailable', 503);
    await promoteActivation(db, journal, session);
  }
  return releaseActivationStatus(db, bindings);
}

async function readActiveJournal(db: D1Database, bindings: Bindings, url: URL, action: 'snapshot' | 'changes') {
  const [journal] = bindings;
  const available = db.prepare(`SELECT 1 WHERE ${authorized} AND ${stageOpen} AND EXISTS (
    SELECT 1 FROM migration_fixture_activation a JOIN synced_fixture_journals j USING (journal)
    WHERE a.journal = ?1 AND a.session_id = ?2 AND a.active = 1 AND j.active = 1 AND a.original_phone_removed_at_ms IS NULL
  )`).bind(...bindings);
  if (!await available.first()) return error('not_found', 404);
  const result = action === 'snapshot' ? await readAcceptedSnapshot(db, journal)
    : await readAcceptedChanges(db, journal, url.searchParams);
  // Fragment reads may span multiple batches. Recheck the fence after materialization.
  if (!await available.first()) return error('not_found', 404);
  if ('error' in result && result.error) return error(result.error, result.error === 'resync_required' ? 410 : 400);
  return reply(result);
}

async function signIn(request: Request, url: URL, db: D1Database, journal: string, id: string, ownerCode: string, owner: string) {
  const page = (contents: string, status = 200) => ownerPage('Sign in to prepare private sync', contents, status);
  const filter = `journal = ?1 AND id = ?2 AND expires_at_ms > ${databaseNow} AND approval_hash IS NULL AND ${unused}`;
  const unavailable = () => page('<p>This request is unavailable. Start again in Activity Logger.</p>', 409);
  if (request.method === 'GET') {
    const pending = await db.prepare(`SELECT 1 FROM release_stage_requests WHERE ${filter}`).bind(journal, id).first();
    if (!pending) return unavailable();
    return page(`<p>Enter the owner access code to review saved text in the app.</p>
<form method="post"><label>Owner access code <input name="code" type="password" required></label>
<button type="submit">Sign in</button></form>`);
  }
  const form = await readOwnerForm(request, url, page);
  if (form instanceof Response) return form;
  if (!matchesOwnerCode(form.get('code') ?? '', ownerCode)) return page('<p>The owner access code was rejected.</p>', 401);
  const approval = Array.from(crypto.getRandomValues(new Uint8Array(32)), (part) => part.toString(16).padStart(2, '0')).join('');
  const result = await db.prepare(`UPDATE release_stage_requests SET owner = ?3, approval_hash = ?4,
      approval_expires_at_ms = min(expires_at_ms, ${databaseNow} + 300000) WHERE ${filter}`)
    .bind(journal, id, owner, await digest(approval)).run();
  if (!result.meta.changes) return unavailable();
  return page(`<p>Review and approve the private upload in Activity Logger.</p>
<p><a href="${callback}?requestId=${id}&amp;approval=${approval}">Return to Activity Logger</a></p>`);
}

async function writeBatch(db: D1Database, request: Request, gate: string, bindings: Bindings) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return error('batch_size', 413);
  const body = await request.text();
  if (encoder.encode(body).length > maxBodyBytes) return error('batch_size', 413);
  const batch = parseBatch(body);
  if (!batch) return error('invalid_batch', 400);
  // Authorization and the contiguous append happen in the same transaction. An
  // interrupted response is acknowledged only if the stored bytes match exactly.
  const [, result] = await db.batch<{ request_body: string }>([
    db.prepare(`INSERT INTO staged_text_batches (session_id, batch_number, request_body)
      SELECT ?2, ?5, ?6 WHERE ${gate}
        AND ?5 = coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?2), 0) + 1
      ON CONFLICT DO NOTHING`).bind(...bindings, batch.number, body),
    db.prepare(`SELECT request_body FROM staged_text_batches WHERE session_id = ?2 AND batch_number = ?5 AND ${gate}`)
      .bind(...bindings, batch.number),
  ]);
  if (!result) throw new Error('Staged batch receipt result is missing');
  const stored = result.results[0];
  if (!stored) return error('unexpected_batch', 409);
  return stored.request_body === body ? reply({ acknowledged: batch.number }) : error('different_retry', 409);
}

async function readJson(request: Request, limit = 1024) {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  const body = await request.text();
  return body.length <= limit ? parseJson(body) : null;
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return reply({ error: code }, status);
}
