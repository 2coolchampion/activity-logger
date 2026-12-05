import { z } from 'zod';
import { encoder, matchesOwnerCode, ownerCodePattern as keyPattern, ownerId } from './owner-auth';
import { ownerPage, readOwnerForm } from './owner-forms';
import { digest, maxBodyBytes, parseBatch, parseJson, protocol, readStage } from './staging-protocol';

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

export async function releaseStage(request: Request, db: D1Database, journal: string, ownerCode: string) {
  const url = new URL(request.url);
  const path = url.pathname.slice(releaseStagingPath.length);
  const owner = await ownerId(ownerCode);
  const browser = /^\/browser\/([a-f0-9-]+)$/.exec(path);
  if (browser && uuid.safeParse(browser[1]).success) return signIn(request, url, db, journal, browser[1], ownerCode, owner);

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
  const pending = /^\/requests\/([a-f0-9-]+)\/(redeem|cancel)$/.exec(path);
  if (pending && uuid.safeParse(pending[1]).success && request.method === 'POST') {
    const [, id, action] = pending;
    const filter = `journal = ?1 AND id = ?2 AND attempt_hash = ?3 AND installation_id = ?4
      AND expires_at_ms > ${databaseNow}`;
    const input = await readJson(request);
    if (action === 'cancel') {
      const body = installation.safeParse(input);
      if (!body.success) return error('invalid_request', 400);
      const attempt = `journal = ?1 AND id = ?2 AND attempt_hash = ?3 AND installation_id = ?4`;
      const completed = `EXISTS (SELECT 1 FROM release_stage_installations
        WHERE journal = ?1 AND session_id = ?2 AND attempt_hash = ?3 AND installation_id = ?4)`;
      const emptyStage = `NOT EXISTS (SELECT 1 FROM staged_text_batches WHERE session_id = ?2)`;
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
      const state = outcome.results[0].state;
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

  const stage = /^\/sessions\/([a-f0-9-]+)(?:\/(batches|checkpoint))?$/.exec(path);
  if (!stage || !uuid.safeParse(stage[1]).success) return error('not_found', 404);
  const [, session, action] = stage;
  const gate = `EXISTS (SELECT 1 FROM release_stage_installations
    WHERE journal = ?1 AND session_id = ?2 AND credential_hash = ?3 AND owner = ?4) AND ${inactive}`;
  const bindings = [journal, session, hash, owner] as const;
  const permitted = await db.prepare(`SELECT 1 WHERE ${gate}`).bind(...bindings).first();
  if (!permitted) return error('unauthorized', 401);
  if (!action && request.method === 'GET') return reply({ protocol, journalId: journal, sessionId: session });
  if (action === 'batches' && request.method === 'POST') return writeBatch(db, request, gate, bindings);
  if (action === 'checkpoint' && request.method === 'GET') {
    const raw = url.searchParams.get('through');
    const through = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(through)) return error('invalid_checkpoint', 400);
    const result = await readStage(db, session, through, true);
    return result ? reply(result.checkpoint) : error('inconsistent_stage', 409);
  }
  return error('not_found', 404);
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

async function writeBatch(db: D1Database, request: Request, gate: string, bindings: readonly [string, string, string, string]) {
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
  const stored = result.results[0];
  if (!stored) return error('unexpected_batch', 409);
  return stored.request_body === body ? reply({ acknowledged: batch.number }) : error('different_retry', 409);
}

async function readJson(request: Request) {
  if (Number(request.headers.get('Content-Length')) > 1024) return null;
  const body = await request.text();
  return body.length <= 1024 ? parseJson(body) : null;
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(code: string, status: number) {
  return reply({ error: code }, status);
}
