import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';

const stagingPath = '/v1/journal-staging';
const journal = 'release-agent-edit-journal';
const rehearsal = { RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal };
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

test('agent note editing, write-capable note_id/revision reads, optimistic conflicts, retirement safety, and live-batches round-trip',
  { timeout: 180000 }, async (t) => {
    const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
    const fetchRoute = (route, bearer, body) => fetch(worker.origin + stagingPath + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${journal}', 0)`);
    await worker.start(rehearsal);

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

    const registration = await registerClient(worker.origin);

    // 1. Read-only notes:synced-query token is rejected on edit_synced_note and does not expose note_id/revision.
    const readOnly = await authorize(t, worker, registration, 'notes:synced-query');
    await assert.rejects(
      readOnly.call('edit_synced_note', {
        note_id: phoneNoteId, base_revision: 1, text: 'Unauthorized edit', operation_id: randomUUID(),
      }),
      /Tool edit_synced_note not found/,
    );
    const readQuery = onlyText(await readOnly.call('request_synced_notes', {
      from: '2025-05-10', to: '2025-05-10', time_zone: 'Europe/Zagreb',
    }));
    const readReview = await submitApproval(readQuery.approval_url, { decision: 'review', code: worker.ownerCode });
    const readProof = (await readReview.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(readProof);
    assert.equal((await submitApproval(readQuery.approval_url, { decision: 'approve', proof: readProof })).status, 200);

    const readListed = onlyText(await readOnly.call('list_synced_notes', { execution_id: readQuery.execution_id }));
    assert.equal(readListed.notes.length, 1);
    assert.equal('note_id' in readListed.notes[0], false);
    assert.equal('revision' in readListed.notes[0], false);
    const readGot = onlyText(await readOnly.call('get_synced_notes', {
      execution_id: readQuery.execution_id, refs: [readListed.notes[0].ref],
    }));
    assert.equal('note_id' in readGot.notes[0], false);
    assert.equal('revision' in readGot.notes[0], false);

    // 2. Write-capable token reads note_id + revision from list_synced_notes and get_synced_notes.
    const editor = await authorize(t, worker, registration, 'notes:synced-query notes:synced-write', {
      connectionLabel: 'MacBook Air',
    });
    const writeQuery = onlyText(await editor.call('request_synced_notes', {
      from: '2025-05-10', to: '2025-05-10', time_zone: 'Europe/Zagreb',
    }));
    const writeReview = await submitApproval(writeQuery.approval_url, { decision: 'review', code: worker.ownerCode });
    const writeProof = (await writeReview.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(writeProof);
    assert.equal((await submitApproval(writeQuery.approval_url, { decision: 'approve', proof: writeProof })).status, 200);

    const writeListed = onlyText(await editor.call('list_synced_notes', { execution_id: writeQuery.execution_id }));
    assert.equal(writeListed.notes.length, 1);
    assert.equal(writeListed.notes[0].note_id, phoneNoteId);
    assert.equal(writeListed.notes[0].revision, 1);

    const writeGot = onlyText(await editor.call('get_synced_notes', {
      execution_id: writeQuery.execution_id, refs: [writeListed.notes[0].ref],
    }));
    assert.equal(writeGot.notes[0].note_id, phoneNoteId);
    assert.equal(writeGot.notes[0].revision, 1);
    assert.equal(writeGot.notes[0].text, 'Typed on Android phone.');

    // 3. Edit the note with matching base_revision = 1 -> accepted at rev 2 with provenance.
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

    // 4. Retry with identical operation_id returns identical result; mismatched or cross-connection reuse fails.
    const retried = onlyText(await editor.call('edit_synced_note', {
      note_id: phoneNoteId,
      base_revision: 1,
      text: 'Typed on Android phone. Polished on MacBook Air.',
      operation_id: editOpId,
      edited_at: sourceEditedAt,
    }));
    assert.deepEqual(retried, edited);

    const mismatchedText = await editor.call('edit_synced_note', {
      note_id: phoneNoteId,
      base_revision: 1,
      text: 'Different text',
      operation_id: editOpId,
      edited_at: sourceEditedAt,
    });
    assert.equal(mismatchedText.isError, true);

    const otherEditor = await authorize(t, worker, registration, 'notes:synced-write', {
      connectionLabel: 'Work Laptop',
    });
    const crossConn = await otherEditor.call('edit_synced_note', {
      note_id: phoneNoteId,
      base_revision: 1,
      text: 'Typed on Android phone. Polished on MacBook Air.',
      operation_id: editOpId,
      edited_at: sourceEditedAt,
    });
    assert.equal(crossConn.isError, true);

    // 5. Stale base_revision = 1 returns structured conflict without overwriting rev 2 or leaking current_text.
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

    // 6. /changes?after=<cursor> returns the agent edit with provenance.
    const changesBody = await (await fetchRoute(`${session}/changes?after=${activated.cursor}`, attempt.credential)).json();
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

    // 7. Round-trip two-way conflict detection via Android live-batches:
    // 7a. Stale offline Android edit with baseRevision = 1 returns conflictRevision: 2 without overwriting.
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
    const staleResp = await fetchRoute(`${session}/live-batches`, attempt.credential, {
      number: 2, sequence: 2, noteId: phoneNoteId, offset: 0, part: staleAndroidPayload, final: true, baseRevision: 1,
    });
    assert.equal(staleResp.status, 200);
    assert.deepEqual(await staleResp.json(), { acknowledged: 2, conflictRevision: 2 });

    // 7b. Android edit after pulling rev 2 with baseRevision = 2 succeeds cleanly at rev 3!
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
    const freshResp = await fetchRoute(`${session}/live-batches`, attempt.credential, {
      number: 3, sequence: 3, noteId: phoneNoteId, offset: 0, part: freshAndroidPayload, final: true, baseRevision: 2,
    });
    assert.equal(freshResp.status, 200);
    assert.deepEqual(await freshResp.json(), { acknowledged: 3 });

    const afterPhoneEdit = await (await fetchRoute(`${session}/changes?after=${edited.cursor}`, attempt.credential)).json();
    assert.equal(afterPhoneEdit.changes.length, 1);
    assert.equal(afterPhoneEdit.changes[0].noteId, phoneNoteId);
    assert.equal(afterPhoneEdit.changes[0].revision, 3);
    assert.equal(afterPhoneEdit.changes[0].text, 'Typed on Android phone. Polished on MacBook Air. Updated on phone.');

    // 8. Trashing (retiring) the note at baseRevision = 3 succeeds at rev 4; subsequent edit_synced_note returns status: "retired".
    const trashResp = await fetchRoute(`${session}/live-batches`, attempt.credential, {
      number: 4, sequence: 4, noteId: phoneNoteId, offset: 0, part: null, final: true, baseRevision: 3,
    });
    assert.equal(trashResp.status, 200);
    assert.deepEqual(await trashResp.json(), { acknowledged: 4 });

    const retiredResult = onlyText(await editor.call('edit_synced_note', {
      note_id: phoneNoteId,
      base_revision: 3,
      text: 'Must not resurrect deleted note',
      operation_id: randomUUID(),
    }));
    assert.deepEqual(retiredResult, {
      status: 'retired',
      note_id: phoneNoteId,
      deleted_revision: 4,
    });

    // Editing a nonexistent note returns an error.
    const missing = await editor.call('edit_synced_note', {
      note_id: 'does-not-exist',
      base_revision: 1,
      text: 'Missing note',
      operation_id: randomUUID(),
    });
    assert.equal(missing.isError, true);
  });
