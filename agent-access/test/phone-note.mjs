import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { onlyText } from './query-worker.mjs';

const stagingPath = '/v1/journal-staging';
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

export async function stagePhoneNote(worker, journal) {
  const fetchRoute = (route, bearer, body) => fetch(worker.origin + stagingPath + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // Stage and activate an Android-created note at revision 1.
  const attempt = { secret: key(), installationId: randomUUID(), credential: key() };
  const started = await (await fetchRoute('/start', attempt.secret, { installationId: attempt.installationId })).json();
  const signInResponse = await fetch(started.signInUrl, {
    method: 'POST',
    headers: { Origin: worker.origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: worker.ownerCode }),
  });
  assert.equal(signInResponse.status, 200);
  const callback = (await signInResponse.text())
    .match(/href="(io\.github\.twocoolchampion\.activitylogger\.staging:[^"]+)"/)?.[1];
  assert.ok(callback);
  const approval = new URL(callback.replace('&amp;', '&')).searchParams.get('approval');
  assert.equal((await fetchRoute(`/requests/${started.requestId}/redeem`, attempt.secret, {
    installationId: attempt.installationId, journalId: journal, credential: attempt.credential, approval,
  })).status, 200);

  const session = `/sessions/${started.requestId}`;
  const phoneNoteId = 'phone-note-1';
  const createdAtMs = Date.parse('2025-05-10T09:00:00+02:00');
  const initialPayload = JSON.stringify({
    id: phoneNoteId,
    text: 'Typed on Android phone.',
    formatting: '',
    created_at_ms: createdAtMs,
    updated_at_ms: createdAtMs + 1000,
    legacy_saved_time: false,
    zone_id_at_capture: 'Europe/Zagreb',
    history: [
      {
        sequence: 1, group_id: 1, at_ms: createdAtMs + 1000, kind: 'insert',
        offset_utf16: 0, removed: '', inserted: 'Typed on Android phone.', gap_ms: 3000,
      },
    ],
  });
  assert.equal((await fetchRoute(`${session}/batches`, attempt.credential, {
    number: 1, sequence: 1, noteId: phoneNoteId, offset: 0, part: initialPayload, final: true,
  })).status, 200);
  const checkpoint = {
    through: 1,
    sequence: 1,
    manifest: hash(`staged-text-v1\nnote ${phoneNoteId} ${hash(initialPayload)}\n`),
  };
  const activated = await (await fetchRoute(`${session}/activation`, attempt.credential, checkpoint)).json();
  assert.equal(activated.state, 'active');

  const route = (path, body) => fetchRoute(`${session}/${path}`, attempt.credential, body);
  return { phoneNoteId, createdAtMs, activated, route };
}

export async function editPhoneNote(editor, phoneNoteId) {
  const editOpId = randomUUID();
  const sourceEditedAt = '2025-05-10T10:15:00+02:00';
  const edited = onlyText(await editor.call('edit_synced_note', {
    note_id: phoneNoteId,
    base_revision: 1,
    text: 'Typed on Android phone. Polished on MacBook Air.',
    operation_id: editOpId,
    edited_at: sourceEditedAt,
  }));
  assert.equal(edited.status, 'edited');
  assert.equal(edited.note_id, phoneNoteId);
  assert.equal(edited.base_revision, 1);
  assert.equal(edited.revision, 2);
  assert.match(edited.cursor, /^[a-f0-9-]{36}$/);
  assert.equal(edited.edited_at, new Date(sourceEditedAt).toISOString());
  assert.equal(edited.source_edited_at, new Date(sourceEditedAt).toISOString());
  assert.equal(edited.provenance.label, 'MacBook Air');
  assert.equal(edited.provenance.client_name, 'OpenCode · Home server <fixture>');
  return { edited, sourceEditedAt, editOpId };
}

export async function recoverPhoneEdit(editor, phone, edit) {
  const { phoneNoteId, createdAtMs, activated, route } = phone;
  const { edited, sourceEditedAt } = edit;
  // Stale base_revision = 1 returns structured conflict without overwriting rev 2 or leaking current_text.
  const staleConflict = onlyText(await editor.call('edit_synced_note', {
    note_id: phoneNoteId,
    base_revision: 1,
    text: 'Stale agent edit',
    operation_id: randomUUID(),
  }));
  assert.deepEqual(staleConflict, {
    status: 'conflict',
    note_id: phoneNoteId,
    current_revision: 2,
  });
  assert.equal('current_text' in staleConflict, false);

  // /changes?after=<cursor> returns the agent edit with provenance.
  const changesBody = await (await route(`changes?after=${activated.cursor}`)).json();
  assert.equal(changesBody.changes.length, 1);
  assert.deepEqual(changesBody.changes[0], {
    noteId: phoneNoteId,
    revision: 2,
    text: 'Typed on Android phone. Polished on MacBook Air.',
    provenance: {
      connectionId: edited.provenance.connection_id,
      clientName: 'OpenCode · Home server <fixture>',
      label: 'MacBook Air',
      createdAtMs,
      editedAtMs: Date.parse(sourceEditedAt),
      sourceEditedAtMs: Date.parse(sourceEditedAt),
      acceptedAtMs: Date.parse(edited.accepted_at),
      captureZone: 'Europe/Zagreb',
    },
  });

  // Round-trip two-way conflict detection via Android live-batches:
  // Stale offline Android edit with baseRevision = 1 returns conflictRevision: 2 without overwriting.
  const staleAndroidPayload = JSON.stringify({
    id: phoneNoteId,
    text: 'Offline Android edit based on rev 1.',
    formatting: '',
    created_at_ms: createdAtMs,
    updated_at_ms: createdAtMs + 5000,
    legacy_saved_time: false,
    zone_id_at_capture: 'Europe/Zagreb',
    history: [
      {
        sequence: 1, group_id: 1, at_ms: createdAtMs + 1000, kind: 'insert',
        offset_utf16: 0, removed: '', inserted: 'Typed on Android phone.', gap_ms: 3000,
      },
      {
        sequence: 2, group_id: 2, at_ms: createdAtMs + 5000, kind: 'replace',
        offset_utf16: 0, removed: 'Typed on Android phone.', inserted: 'Offline Android edit based on rev 1.', gap_ms: 3000,
      },
    ],
  });
  const staleResp = await route('live-batches', {
    number: 2, sequence: 2, noteId: phoneNoteId, offset: 0, part: staleAndroidPayload, final: true, baseRevision: 1,
  });
  assert.equal(staleResp.status, 200);
  assert.deepEqual(await staleResp.json(), { acknowledged: 2, conflictRevision: 2 });

  // Android edit after pulling rev 2 with baseRevision = 2 succeeds cleanly at rev 3!
  const freshAndroidPayload = JSON.stringify({
    id: phoneNoteId,
    text: 'Typed on Android phone. Polished on MacBook Air. Updated on phone.',
    formatting: '',
    created_at_ms: createdAtMs,
    updated_at_ms: Date.parse(sourceEditedAt) + 5000,
    legacy_saved_time: false,
    zone_id_at_capture: 'Europe/Zagreb',
    history: [
      {
        sequence: 1, group_id: 1, at_ms: createdAtMs + 1000, kind: 'insert',
        offset_utf16: 0, removed: '', inserted: 'Typed on Android phone.', gap_ms: 3000,
      },
      {
        sequence: 2, group_id: 2, at_ms: Date.parse(sourceEditedAt), kind: 'insert',
        offset_utf16: 23, removed: '', inserted: ' Polished on MacBook Air.', gap_ms: 3000,
      },
      {
        sequence: 3, group_id: 3, at_ms: Date.parse(sourceEditedAt) + 5000, kind: 'insert',
        offset_utf16: 48, removed: '', inserted: ' Updated on phone.', gap_ms: 3000,
      },
    ],
  });
  const freshResp = await route('live-batches', {
    number: 3, sequence: 3, noteId: phoneNoteId, offset: 0, part: freshAndroidPayload, final: true, baseRevision: 2,
  });
  assert.equal(freshResp.status, 200);
  assert.deepEqual(await freshResp.json(), { acknowledged: 3 });

  const afterPhoneEdit = await (await route(`changes?after=${edited.cursor}`)).json();
  assert.equal(afterPhoneEdit.changes.length, 1);
  assert.equal(afterPhoneEdit.changes[0].noteId, phoneNoteId);
  assert.equal(afterPhoneEdit.changes[0].revision, 3);
  assert.equal(afterPhoneEdit.changes[0].text, 'Typed on Android phone. Polished on MacBook Air. Updated on phone.');
}
