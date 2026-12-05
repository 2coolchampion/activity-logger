import { z } from 'zod';
import { fixtureJournal as journal } from './fixture-journal';
import { encoder, matchesOwnerCode, ownerCodePattern as keyPattern, ownerId } from './owner-auth';
import { ownerPage, readOwnerForm } from './owner-forms';

export const replacementPath = '/v1/replacement';
const browserPath = `${replacementPath}/browser`;
const callback = 'io.github.twocoolchampion.activitylogger.enrollment://callback';
const attemptLifetimeMs = 15 * 60 * 1000;
const approvalLifetimeMs = 5 * 60 * 1000;
const uuid = z.uuid().regex(/^[a-f0-9-]+$/);
const installation = { installationId: uuid };
const installBody = z.strictObject(installation);
const journalBody = z.strictObject({ ...installation, journalId: z.literal(journal) });
const key = z.string().regex(keyPattern);
const redeemBody = journalBody.extend({ approval: key, credential: key });
const databaseNow = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const activeJournal = `EXISTS (SELECT 1 FROM migration_fixture_activation a
  JOIN synced_fixture_journals j USING (journal)
  WHERE a.journal = ?1 AND a.active = 1 AND j.active = 1)`;

type Env = {
  STAGE: D1Database;
  PUBLIC_ORIGIN: string;
  OWNER_ACCESS_CODE?: string;
  MIGRATION_STAGE_KEY?: string;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
};
type Pending = {
  review_hash: string | null;
  owner: string | null;
  approval_hash: string | null;
};
export type Installation = {
  installationId: string;
  journalId: string;
  streamId: string;
  credentialHash: string;
  removedAtMs: number | null;
};

// A browser has the request ID. The originating installation separately holds
// the attempt secret, so the browser link alone cannot authorize an installation.
export async function enrollment(request: Request, url: URL, env: Env, path: string): Promise<Response | null> {
  if (path !== '/start' && !path.startsWith('/browser/') && !path.startsWith('/requests/')) return null;
  const ownerCode = env.OWNER_ACCESS_CODE;
  if (!ownerCode || !keyPattern.test(ownerCode)) return enrollmentError('unavailable', 503);
  if (path.startsWith('/browser/')) return browserSignIn(request, url, env.STAGE, path.slice('/browser/'.length), ownerCode);
  const attempt = bearer(request);
  if (!attempt) return enrollmentError('unauthorized', 401);
  const attemptHash = await digest(attempt);
  if (path === '/start' && request.method === 'POST') {
    const body = installBody.safeParse(await readJson(request));
    if (!body.success) return enrollmentError('invalid_request', 400);
    const requestId = crypto.randomUUID();
    await env.STAGE.prepare(`DELETE FROM replacement_requests WHERE expires_at_ms <= ${databaseNow}`).run();
    const inserted = await env.STAGE.prepare(`INSERT INTO replacement_requests
      (journal, id, installation_id, attempt_hash, expires_at_ms)
      SELECT ?1, ?2, ?3, ?4, ${databaseNow} + ?5 WHERE ${activeJournal}
        AND NOT EXISTS (SELECT 1 FROM replacement_installations
          WHERE journal = ?1 AND installation_id = ?3 AND removed_at_ms IS NOT NULL)
      RETURNING expires_at_ms AS expiresAtMs`)
      .bind(journal, requestId, body.data.installationId, attemptHash, attemptLifetimeMs).first<{ expiresAtMs: number }>();
    if (!inserted) return enrollmentError('journal_unavailable', 404);
    return enrollmentReply({ requestId, signInUrl: `${url.origin}${browserPath}/${requestId}`, ...inserted });
  }
  const match = /^\/requests\/([a-f0-9-]+)\/(review|confirm|redeem|cancel)$/.exec(path);
  if (!match || !uuid.safeParse(match[1]).success) return enrollmentError('not_found', 404);
  const [, id, operation] = match;
  const schema = operation === 'redeem' ? redeemBody : operation === 'confirm' ? journalBody : installBody;
  if (request.method !== (operation === 'review' ? 'GET' : 'POST')) return enrollmentError('not_found', 404);
  const body = schema.safeParse(operation === 'review'
    ? { installationId: url.searchParams.get('installationId') } : await readJson(request));
  if (!body.success) return enrollmentError('invalid_request', 400);
  const { installationId } = body.data;
  const db = env.STAGE;
  const requestFilter = `journal = ?1 AND id = ?2 AND installation_id = ?3 AND attempt_hash = ?4
    AND expires_at_ms > ${databaseNow} AND NOT EXISTS (SELECT 1 FROM replacement_installations
      WHERE journal = ?1 AND installation_id = ?3 AND removed_at_ms IS NOT NULL)`;
  const args = [journal, id, installationId, attemptHash] as const;
  if (operation === 'cancel') {
    const result = await db.prepare(`DELETE FROM replacement_requests WHERE ${requestFilter}
      AND NOT EXISTS (SELECT 1 FROM replacement_installations WHERE request_id = ?2)`).bind(...args).run();
    return result.meta.changes ? enrollmentReply({ canceled: true }) : enrollmentError('request_unavailable', 409);
  }
  const pending = await db.prepare(`SELECT review_hash, owner, approval_hash
    FROM replacement_requests WHERE ${requestFilter} AND ${activeJournal}`).bind(...args).first<Pending>();
  if (!pending) return enrollmentError('request_unavailable', 409);
  const owner = await ownerId(ownerCode);
  if (operation === 'redeem') {
    const supplied = redeemBody.parse(body.data);
    if (supplied.credential === attempt || [ownerCode, env.MIGRATION_STAGE_KEY, env.FIXTURE_KEY_A, env.FIXTURE_KEY_B]
      .includes(supplied.credential)) return enrollmentError('invalid_request', 400);
    const [credentialHash, approvalHash] = await Promise.all([digest(supplied.credential), digest(supplied.approval)]);
    // The unique request ID, installation ID and credential hash in the same
    // conditional insertion prevent both approval replay and concurrent enrollment.
    const result = await db.prepare(`INSERT INTO replacement_installations
      (journal, installation_id, request_id, credential_hash, stream_id)
      SELECT journal, installation_id, id, ?5, ?6 FROM replacement_requests
      WHERE ${requestFilter} AND owner = ?7 AND approval_hash = ?8 AND approval_expires_at_ms > ${databaseNow}
        AND ${activeJournal} ON CONFLICT DO NOTHING`)
      .bind(...args, credentialHash, crypto.randomUUID(), owner, approvalHash).run();
    return result.meta.changes ? enrollmentReply({ journalId: journal, installationId }) : enrollmentError('invalid_approval', 409);
  }
  const proof = request.headers.get('X-Replacement-Review-Proof');
  if (!proof || !keyPattern.test(proof) || pending.owner !== owner || pending.review_hash !== await digest(proof)) {
    return enrollmentError('sign_in_required', 409);
  }
  if (operation === 'review') {
    const change = await db.prepare(`SELECT (SELECT accepted_at_ms FROM operations
      WHERE journal = ?1 AND accepted = 1 ORDER BY sequence DESC LIMIT 1) AS latestAcceptedChangeAtMs,
      EXISTS (SELECT 1 FROM migration_fixture_activation WHERE journal = ?1 AND original_phone_removed_at_ms IS NULL) AS originalEnrolled
      WHERE ${activeJournal} AND EXISTS (SELECT 1 FROM replacement_requests
        WHERE ${requestFilter} AND review_hash = ?5 AND owner = ?6)`)
      .bind(...args, pending.review_hash, owner).first<{ latestAcceptedChangeAtMs: number | null; originalEnrolled: number }>();
    if (!change) return enrollmentError('request_unavailable', 409);
    return enrollmentReply({ journalId: journal, journalName: 'Synthetic walk journal',
      latestAcceptedChangeAtMs: change.latestAcceptedChangeAtMs, oldPhoneEnrolled: change.originalEnrolled === 1 });
  }
  if (pending.approval_hash) return enrollmentError('already_confirmed', 409);
  const approval = randomKey();
  const confirmed = await db.prepare(`UPDATE replacement_requests SET approval_hash = ?5,
      approval_expires_at_ms = min(${databaseNow} + ?6, expires_at_ms)
    WHERE ${requestFilter} AND approval_hash IS NULL AND review_hash = ?7 AND owner = ?8 AND ${activeJournal}
    RETURNING approval_expires_at_ms AS expiresAtMs`)
    .bind(...args, await digest(approval), approvalLifetimeMs, pending.review_hash, owner).first<{ expiresAtMs: number }>();
  return confirmed ? enrollmentReply({ approval, ...confirmed }) : enrollmentError('request_unavailable', 409);
}

async function browserSignIn(request: Request, url: URL, db: D1Database, id: string, ownerCode: string) {
  const page = (contents: string, status = 200) => ownerPage('Sign in to Activity Logger', contents, status);
  if (!uuid.safeParse(id).success) return page('<p>Start again in Activity Logger.</p>', 404);
  const filter = `journal = ?1 AND id = ?2 AND expires_at_ms > ${databaseNow} AND approval_hash IS NULL AND ${activeJournal}
    AND NOT EXISTS (SELECT 1 FROM replacement_installations i
      WHERE i.journal = ?1 AND i.installation_id = replacement_requests.installation_id AND i.removed_at_ms IS NOT NULL)`;
  if (request.method === 'GET') {
    const pending = await db.prepare(`SELECT 1 FROM replacement_requests WHERE ${filter}`).bind(journal, id).first();
    if (!pending) return page('<p>This request has expired. Start again in Activity Logger.</p>', 409);
    return page(`<p>Enter the owner access code to review your journal in the app.</p>
<form method="post"><label>Owner access code <input name="code" type="password" required></label>
<button type="submit">Sign in</button></form>`);
  }
  const form = await readOwnerForm(request, url, page);
  if (form instanceof Response) return form;
  if (!matchesOwnerCode(form.get('code') ?? '', ownerCode)) return page('<p>The owner access code was rejected. Return and try again.</p>', 401);
  const proof = randomKey();
  const result = await db.prepare(`UPDATE replacement_requests SET review_hash = ?3, owner = ?4 WHERE ${filter}`)
    .bind(journal, id, await digest(proof), await ownerId(ownerCode)).run();
  if (!result.meta.changes) return page('<p>This request has expired. Start again in Activity Logger.</p>', 409);
  return page(`<p>Review and confirm the journal in Activity Logger.</p>
<p><a href="${callback}?requestId=${id}&amp;reviewProof=${proof}">Return to Activity Logger</a></p>`);
}

export async function authenticateInstallation(request: Request, db: D1Database) {
  const credential = bearer(request);
  if (!credential) return null;
  return readInstallation(db, await digest(credential));
}

export function readInstallation(db: D1Database, credentialHash: string) {
  return db.prepare(`SELECT installation_id AS installationId, journal AS journalId,
      stream_id AS streamId, credential_hash AS credentialHash, removed_at_ms AS removedAtMs FROM replacement_installations
    WHERE journal = ?1 AND credential_hash = ?2 AND ${activeJournal}`)
    .bind(journal, credentialHash).first<Installation>();
}

function bearer(request: Request) {
  return request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
}

async function readJson(request: Request) {
  // The requests here contain at most four short identifiers. The browser
  // form and note writes use their own body limits.
  if (Number(request.headers.get('Content-Length')) > 1024) return null;
  const body = await request.text();
  if (body.length > 1024) return null;
  try { return JSON.parse(body); } catch { return null; }
}

export async function digest(text: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
}

function randomKey() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function enrollmentReply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function enrollmentError(code: string, status: number) {
  return enrollmentReply({ error: code }, status);
}
