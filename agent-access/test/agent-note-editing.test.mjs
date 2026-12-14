import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, onlyText, registerClient, submitApproval } from './query-worker.mjs';
import { editPhoneNote, recoverPhoneEdit, stagePhoneNote } from './phone-note.mjs';

const journal = 'release-agent-edit-journal';
const rehearsal = { RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal };

test('agent note editing, write-capable note_id/revision reads, optimistic conflicts, retirement safety, and live-batches round-trip',
  { timeout: 180000 }, async (t) => {
    const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');

    await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${journal}', 0)`);
    await worker.start(rehearsal);

    const phone = await stagePhoneNote(worker, journal);
    const { phoneNoteId, route } = phone;

    const registration = await registerClient(worker.origin);

    // Read-only notes:synced-query token is rejected on edit_synced_note and does not expose note_id/revision.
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

    // Write-capable token reads note_id + revision from list_synced_notes and get_synced_notes.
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

    // Edit the note with matching base_revision = 1 -> accepted at rev 2 with provenance.
    const edit = await editPhoneNote(editor, phoneNoteId);
    const { edited, editOpId, sourceEditedAt } = edit;

    // Retry with identical operation_id returns identical result; mismatched or cross-connection reuse fails.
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

    await recoverPhoneEdit(editor, phone, edit);

    // Trashing (retiring) the note at baseRevision = 3 succeeds at rev 4; subsequent edit_synced_note returns status: "retired".
    const trashResp = await route('live-batches', {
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
