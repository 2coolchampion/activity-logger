import { z } from 'zod';
import { encoder, escapeHtml, matchesOwnerCode, ownerId } from './owner-auth';
import { approvalPath, ownerDecision, ownerReview } from './synced-query-store';

const unavailable = () => page('<p>This request is unavailable or has already been decided. Ask the agent to start a new query.</p>', 409);
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  // Chromium uses this policy for the Origin header on the same-origin form POST.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export async function reviewSyncedQuery(request: Request, url: URL, db: D1Database, code: string) {
  const id = url.pathname.slice(approvalPath.length);
  if (!z.uuid().safeParse(id).success || url.search) return page('<p>Request unavailable.</p>', 404);
  if (request.method === 'GET') return page(`
    <p>Enter your Activity Logger owner access code to review this request.</p>
    <form method="post">
      <p><label>Owner access code <input name="code" type="password" maxlength="64" required></label></p>
      <button name="decision" value="review">Review request</button>
    </form>`);
  if (request.method !== 'POST') return page('<p>Method unavailable.</p>', 405);
  if (request.headers.get('Origin') !== url.origin) return page('<p>Return to the approval link and try again.</p>', 403);
  if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
    return page('<p>Expected a review form.</p>', 415);
  }
  // The form contains only two short values. Bound the body even when Content-Length is absent.
  const reader = request.body?.getReader();
  if (!reader) return page('<p>Expected a review form.</p>', 400);
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 1024) {
      await reader.cancel();
      return page('<p>Form is too large.</p>', 413);
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  const form = new URLSearchParams(body + decoder.decode());
  if (form.size !== 2) return page('<p>Expected a review form.</p>', 400);
  const decision = form.get('decision');
  const owner = await ownerId(code);
  if (decision === 'review') {
    if (!matchesOwnerCode(form.get('code') ?? '', code)) return page('<p>Incorrect owner access code.</p>', 403);
    const pending = await ownerReview(db, owner, id);
    if (!pending) return unavailable();
    const proof = await decisionProof(code, id);
    const dateField = pending.time_field === 'created_at' ? 'Created date' : 'Recorded edit date';
    const bounds = pending.whole_days
      ? 'Both displayed dates are inclusive.'
      : 'The lower bound is inclusive and the upper bound is exclusive.';
    return page(`
      <dl>
        <dt>Connection</dt><dd>${escapeHtml(pending.connection_label)}</dd>
        <dt>Dataset</dt><dd>Active synced text</dd>
        <dt>Date field</dt><dd>${dateField}</dd>
        <dt>From</dt><dd>${escapeHtml(pending.from_display)}</dd>
        <dt>To</dt><dd>${escapeHtml(pending.to_display)}</dd>
        <dt>Time zone</dt><dd>${escapeHtml(pending.time_zone)}</dd>
      </dl>
      <p>${bounds} Approval covers one query and its pages and detail reads.</p>
      <form method="post">
        <input type="hidden" name="proof" value="${proof}">
        <button name="decision" value="approve">Approve once</button>
        <button name="decision" value="deny">Deny</button>
      </form>`);
  }
  if (decision !== 'approve' && decision !== 'deny') return page('<p>Expected a decision.</p>', 400);
  const proof = form.get('proof');
  if (!matchesOwnerCode(proof ?? '', await decisionProof(code, id))) {
    return page('<p>Review the request before deciding.</p>', 403);
  }
  const status = decision === 'approve' ? 'approved' : 'denied';
  const recorded = await ownerDecision(db, owner, id, status);
  if (!recorded) return unavailable();
  return page(`<p>Query ${status}. Return to your agent.</p>`);
}

// This form proof is issued only after owner authentication and is valid for this immutable request.
// The database enforces the request deadline and atomically consumes the only decision.
async function decisionProof(code: string, id: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(`activity-logger query decision: ${id}`));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function page(contents: string, status = 200) {
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review an Activity Logger query</title>
<main><h1>Review a synced-text query</h1>${contents}</main>
</html>`, { status, headers });
}
