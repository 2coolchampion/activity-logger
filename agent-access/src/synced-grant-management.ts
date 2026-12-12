import { z } from 'zod';
import { escapeHtml, labelHasControlCharacters, matchesOwnerCode, ownerId } from './owner-auth';
import { ownerPage, ownerProof, readOwnerForm } from './owner-forms';
import { approvalWindowMs, grantPath, type SyncedJournal, legacySyncedStore } from './synced-query-store';

const grantId = z.uuid();
const grantLabel = z.string().trim().min(1).max(120).refine((value) => !labelHasControlCharacters.test(value));

export async function manageSyncedReadGrants(request: Request, url: URL, journal: SyncedJournal, code: string) {
  const { listGrants, renameGrant, revokeGrant } = journal.postgres ?? legacySyncedStore;
  if (url.search) return page('<p>Page unavailable.</p>', 404);
  if (request.method === 'GET') return page(`
    <p>Enter your Activity Logger owner access code to see current grants.</p>
    <form method="post">
      <p><label>Owner access code <input name="code" type="password" maxlength="64" required></label></p>
      <button name="action" value="view">View active grants</button>
    </form>`);

  const form = await readOwnerForm(request, url, page);
  if (form instanceof Response) return form;
  const action = form.get('action');
  const owner = await ownerId(code);
  let deadline = Date.now() + approvalWindowMs;
  if (action === 'view' && form.size === 2) {
    if (!matchesOwnerCode(form.get('code') ?? '', code)) return page('<p>Incorrect owner access code.</p>', 403);
  } else {
    if ((action !== 'rename' || form.size !== 5) && (action !== 'revoke' || form.size !== 4)) {
      return page('<p>Expected a grant action.</p>', 400);
    }
    const id = grantId.safeParse(form.get('grant'));
    const deadlineValue = form.get('deadline') ?? '';
    deadline = Number(deadlineValue);
    if (!id.success || !/^\d{1,15}$/.test(deadlineValue) || deadline <= Date.now() ||
        !matchesOwnerCode(form.get('proof') ?? '', await grantProof(code, id.data, deadline))) {
      return page(`<p>Authenticate again to manage access.</p><p><a href="${grantPath}">View active grants</a></p>`, 403);
    }
    let updated: boolean;
    if (action === 'rename') {
      const label = grantLabel.safeParse(form.get('label'));
      if (!label.success) return page('<p>Enter a name of 1–120 characters.</p>', 400);
      updated = await renameGrant(journal, owner, id.data, label.data);
    } else {
      updated = await revokeGrant(journal, owner, id.data);
    }
    if (!updated) return page(`<p>This grant is no longer active.</p><p><a href="${grantPath}">View active grants</a></p>`, 409);
  }

  const grants = await listGrants(journal, owner);
  if (!grants.length) return page('<p>There are no active synced-text grants.</p>');
  const sections = await Promise.all(grants.map(async (grant) => {
    const fields = `
      <input type="hidden" name="grant" value="${grant.id}">
      <input type="hidden" name="deadline" value="${deadline}">
      <input type="hidden" name="proof" value="${await grantProof(code, grant.id, deadline)}">`;
    const label = escapeHtml(grant.label);
    return `<section>
      <h2>${label}</h2>
      <p>Active synced text · Approved <time>${new Date(grant.approved_at_ms).toISOString()}</time> ·
        Expires <time>${new Date(grant.expires_at_ms).toISOString()}</time></p>
      <form method="post">${fields}
        <label>Connection name <input name="label" value="${label}" maxlength="120" required></label>
        <button name="action" value="rename">Rename</button>
      </form>
      <form method="post">${fields}
        <button name="action" value="revoke">Revoke access</button>
      </form>
    </section>`;
  }));
  return page(sections.join(''));
}

function grantProof(code: string, id: string, deadline: number) {
  return ownerProof(code, `activity-logger manage synced-read grant: ${id}:${deadline}`);
}

function page(contents: string, status = 200) {
  return ownerPage('Manage synced-text access', contents, status);
}
