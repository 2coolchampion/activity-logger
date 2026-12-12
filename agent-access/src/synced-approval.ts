import { z } from 'zod';
import { escapeHtml, matchesOwnerCode, ownerId } from './owner-auth';
import { ownerPage, ownerProof, readOwnerForm } from './owner-forms';
import { approvalPath, grantDeadline, grantPath, type SyncedJournal, legacySyncedStore } from './synced-query-store';

const unavailable = () => page('<p>This request is unavailable or has already been decided. Ask the agent to start a new query.</p>', 409);
const manageLink = `<a href="${grantPath}">Manage synced-text access</a>`;

export async function reviewSyncedQuery(request: Request, url: URL, journal: SyncedJournal, code: string) {
  const { ownerReview, ownerDecision, grantReadAccess } = journal.postgres ?? legacySyncedStore;
  const id = url.pathname.slice(approvalPath.length);
  if (!z.uuid().safeParse(id).success || url.search) return page('<p>Request unavailable.</p>', 404);
  if (request.method === 'GET') return page(`
    <p>Enter your Activity Logger owner access code to review this request.</p>
    <form method="post">
      <p><label>Owner access code <input name="code" type="password" maxlength="64" required></label></p>
      <button name="decision" value="review">Review request</button>
    </form><p>${manageLink}</p>`);
  const form = await readOwnerForm(request, url, page);
  if (form instanceof Response) return form;
  if (form.size !== 2) return page('<p>Expected a review form.</p>', 400);
  const decision = form.get('decision');
  const owner = await ownerId(code);
  if (decision === 'review') {
    if (!matchesOwnerCode(form.get('code') ?? '', code)) return page('<p>Incorrect owner access code.</p>', 403);
    const pending = await ownerReview(journal, owner, id);
    if (!pending) return unavailable();
    const proof = await decisionProof(code, id);
    const dateField = pending.time_field === 'created_at' ? 'Created date' : 'Recorded edit date';
    const bounds = pending.whole_days
      ? 'Both displayed dates are inclusive.'
      : 'The lower bound is inclusive and the upper bound is exclusive.';
    const projectedExpiry = grantDeadline(Date.now());
    const widenOption = pending.credential_expires_at_ms !== null && pending.credential_expires_at_ms >= projectedExpiry
      ? `<p>Grant this connection access to all active synced text for 30 days from approval.
          It can read notes from any date without another prompt until the grant expires or you revoke it.</p>
        <p>If you approve now, the grant expires at <time>${new Date(projectedExpiry).toISOString()}</time> (UTC).</p>
        <button name="decision" value="grant">Grant 30 days</button>`
      : '<p>For a 30-day grant, reconnect OpenCode with offline access and start a fresh query.</p>';
    return page(`
      <dl>
        <dt>Connection</dt><dd>${escapeHtml(pending.connection_label)}</dd>
        <dt>Dataset</dt><dd>Active synced text</dd>
        <dt>Date field</dt><dd>${dateField}</dd>
        <dt>From</dt><dd>${escapeHtml(pending.from_display)}</dd>
        <dt>To</dt><dd>${escapeHtml(pending.to_display)}</dd>
        <dt>Time zone</dt><dd>${escapeHtml(pending.time_zone)}</dd>
      </dl>
      <p>${bounds} A one-time approval covers this query and its pages and detail reads.</p>
      <form method="post">
        <input type="hidden" name="proof" value="${proof}">
        <button name="decision" value="approve">Approve once</button>
        <button name="decision" value="deny">Deny</button>
        ${widenOption}
      </form>`);
  }
  if (decision !== 'approve' && decision !== 'deny' && decision !== 'grant') return page('<p>Expected a decision.</p>', 400);
  const proof = form.get('proof');
  if (!matchesOwnerCode(proof ?? '', await decisionProof(code, id))) {
    return page('<p>Review the request before deciding.</p>', 403);
  }
  if (decision === 'grant') {
    const expiresAt = await grantReadAccess(journal, owner, id);
    if (expiresAt === null) return unavailable();
    return page(`<p>This connection can read active synced text for 30 days. Access expires at
      <time>${new Date(expiresAt).toISOString()}</time>. Return to your agent.</p><p>${manageLink}</p>`);
  }
  const status = decision === 'approve' ? 'approved' : 'denied';
  const recorded = await ownerDecision(journal, owner, id, status);
  if (!recorded) return unavailable();
  return page(`<p>Query ${status}. Return to your agent.</p>`);
}

// This form proof is issued only after owner authentication and is valid for this immutable request.
// The database enforces the request deadline and atomically consumes the only decision.
function decisionProof(code: string, id: string) {
  return ownerProof(code, `activity-logger query decision: ${id}`);
}

function page(contents: string, status = 200) {
  return ownerPage('Review a synced-text query', contents, status);
}
