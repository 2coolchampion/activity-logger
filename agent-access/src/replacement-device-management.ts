import { z } from 'zod';
import { fixtureJournal as journal } from './fixture-journal';
import { matchesOwnerCode, ownerCodePattern } from './owner-auth';
import { ownerPage, ownerProof, readOwnerForm } from './owner-forms';

const deviceId = /^(original|enrolled):([a-f0-9-]+)$/;
const reviewLifetimeMs = 5 * 60 * 1000;
const activeJournal = `EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1)`;
type Device = { kind: 'original' | 'enrolled'; id: string };

export async function manageSyncedDevices(request: Request, url: URL, db: D1Database, code?: string) {
  if (!code || !ownerCodePattern.test(code)) return page('<p>Service unavailable.</p>', 503);
  if (url.search) return page('<p>Page unavailable.</p>', 404);
  if (request.method === 'GET') return page(`<p>Enter your Activity Logger owner access code to see enrolled phones.</p>
<form method="post"><label>Owner access code <input name="code" type="password" maxlength="64" required></label>
<button name="action" value="list">View enrolled phones</button></form>`);

  const form = await readOwnerForm(request, url, page);
  if (form instanceof Response) return form;
  const action = form.get('action');
  if (action === 'list' && form.size === 2) {
    if (!matchesOwnerCode(form.get('code') ?? '', code)) return page('<p>Incorrect owner access code.</p>', 403);
    const deadline = Date.now() + reviewLifetimeMs;
    const devices = await listDevices(db);
    if (!devices.length) return page('<p>There are no enrolled phones to remove.</p>');
    const sections = await Promise.all(devices.map(async (device) => `<section>
<form method="post">${await actionFields(code, device, 'review', deadline)}
<h2>${label(device)}</h2>${phoneIdentity(device)}<button name="action" value="review">Review removal</button></form></section>`));
    return page(sections.join(''));
  }

  const target = form.get('device')?.match(deviceId);
  const deadlineText = form.get('deadline') ?? '';
  const deadline = Number(deadlineText);
  if ((action !== 'review' && action !== 'remove') || form.size !== 4 || !target || !z.uuid().safeParse(target[2]).success ||
    !/^\d{1,15}$/.test(deadlineText) || deadline <= Date.now()) return unavailableReview();
  const device: Device = { kind: target[1] === 'original' ? 'original' : 'enrolled', id: target[2] };
  if (!matchesOwnerCode(form.get('proof') ?? '', await proof(code, device, action, deadline))) return unavailableReview();
  if (action === 'review') {
    if (!(await listDevices(db)).some(({ kind, id }) => kind === device.kind && id === device.id)) return unavailableDevice();
    return page(`<h2>Remove ${label(device)}?</h2>${phoneIdentity(device)}
<p>This phone will lose access to cloud reads and writes. Notes saved on this phone stay on it.</p>
<form method="post">${await actionFields(code, device, 'remove', deadline)}
<button name="action" value="remove">Confirm removal</button></form>
<p><a href="${url.pathname}">Cancel</a></p>`);
  }

  // Keep the installation bound to its stream and leave its accepted notes intact.
  // This conditional update serializes with the guards on journal writes.
  const result = await db.prepare(device.kind === 'original'
    ? `UPDATE migration_fixture_activation SET original_phone_removed_at_ms = ?3
      WHERE journal = ?1 AND session_id = ?2 AND active = 1 AND original_phone_removed_at_ms IS NULL AND ${activeJournal}`
    : `UPDATE replacement_installations SET removed_at_ms = ?3
      WHERE journal = ?1 AND installation_id = ?2 AND removed_at_ms IS NULL AND ${activeJournal}`)
    .bind(journal, device.id, Date.now()).run();
  if (!result.meta.changes) return unavailableDevice();
  return page(`<p>${label(device)} was removed. Its saved notes stay on that phone.</p>
<p><a href="${url.pathname}">Manage synced phones</a></p>`);
}

async function listDevices(db: D1Database) {
  const { results } = await db.prepare(`SELECT 'original' AS kind, session_id AS id FROM migration_fixture_activation
    WHERE journal = ?1 AND active = 1 AND original_phone_removed_at_ms IS NULL AND ${activeJournal}
    UNION ALL SELECT 'enrolled' AS kind, installation_id AS id FROM replacement_installations
    WHERE journal = ?1 AND removed_at_ms IS NULL AND ${activeJournal}
    ORDER BY kind DESC, id`).bind(journal).all<Device>();
  return results;
}

function label(device: Device) {
  return device.kind === 'original' ? 'Original phone' : `Enrolled phone ${device.id.slice(0, 8)}`;
}

function phoneIdentity(device: Device) {
  return device.kind === 'original' ? '' : `<p>Phone ID <code>${device.id}</code></p>`;
}

function proof(code: string, device: Device, action: 'review' | 'remove', deadline: number) {
  return ownerProof(code, `activity-logger synced phone ${action}: ${journal}:${device.kind}:${device.id}:${deadline}`);
}

async function actionFields(code: string, device: Device, action: 'review' | 'remove', deadline: number) {
  return `<input type="hidden" name="device" value="${device.kind}:${device.id}">
<input type="hidden" name="deadline" value="${deadline}">
<input type="hidden" name="proof" value="${await proof(code, device, action, deadline)}">`;
}

function unavailableReview() {
  return page('<p>Authenticate again to manage synced phones.</p>', 403);
}

function unavailableDevice() {
  return page('<p>This phone is no longer enrolled.</p>', 409);
}

function page(contents: string, status = 200) {
  return ownerPage('Manage synced phones', contents, status);
}
