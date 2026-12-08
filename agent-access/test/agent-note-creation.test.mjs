import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRehearsal } from './release-rehearsal-worker.mjs';
import { authorize, authorizeTools, onlyText, registerClient, submitApproval } from './query-worker.mjs';

const stagingPath = '/v1/journal-staging';
const journal = 'release-agent-create-journal';
const rehearsal = { RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: journal };
const key = () => randomBytes(32).toString('hex');
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

test('distinct write scope, idempotent agent note creation, provenance, query visibility, and change feed',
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

    // Activate an empty release staging session so /changes?after=<cursor> is available.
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
    const emptyCheckpoint = { through: 0, sequence: 0, manifest: hash('staged-text-v1\n') };
    const activated = await (await fetchRoute(`${session}/activation`, attempt.credential, emptyCheckpoint)).json();
    assert.equal(activated.state, 'active');
    assert.match(activated.cursor, /^[a-f0-9-]{36}$/);

    const registration = await registerClient(worker.origin);

    // 1. Read-only notes:synced-query token cannot create notes.
    const readOnly = await authorize(t, worker, registration, 'notes:synced-query');
    assert.doesNotMatch(readOnly.consentHtml, /Write permission requested/);
    assert.deepEqual((await readOnly.client.listTools()).tools.map(({ name }) => name).sort(),
      ['get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
    await assert.rejects(
      readOnly.call('create_synced_note', { text: 'Should fail', operation_id: randomUUID() }),
      /Tool create_synced_note not found/,
    );

    // 2. Write-only notes:synced-write token sees only create_synced_note and shows write warning in consent.
    const writeOnly = await authorize(t, worker, registration, 'notes:synced-write', {
      connectionLabel: 'MacBook Air',
    });
    assert.match(writeOnly.consentHtml, /Write permission requested/);
    assert.deepEqual((await writeOnly.client.listTools()).tools.map(({ name }) => name).sort(),
      ['create_synced_note', 'edit_synced_note']);
    await assert.rejects(
      writeOnly.call('request_synced_notes', { from: '2026-12-07', to: '2026-12-07', time_zone: 'UTC' }),
      /Tool request_synced_notes not found/,
    );

    // 3. Create a note via operations/fixture_feed with distinct source created_at and capture_zone.
    const operationId = randomUUID();
    const sourceCreatedAt = '2024-06-15T08:30:00+02:00';
    const created = onlyText(await writeOnly.call('create_synced_note', {
      text: 'Drafted from MacBook Air agent.',
      operation_id: operationId,
      created_at: sourceCreatedAt,
      capture_zone: 'Europe/Zagreb',
    }));
    assert.match(created.note_id, /^[a-f0-9-]{36}$/);
    assert.equal(created.revision, 1);
    assert.match(created.cursor, /^[a-f0-9-]{36}$/);
    assert.equal(created.created_at, new Date(sourceCreatedAt).toISOString());
    assert.equal(created.source_created_at, new Date(sourceCreatedAt).toISOString());
    assert.ok(Date.parse(created.accepted_at) > Date.parse(sourceCreatedAt));
    assert.equal(created.capture_zone, 'Europe/Zagreb');
    assert.equal(created.provenance.client_name, 'OpenCode · Home server <fixture>');
    assert.equal(created.provenance.label, 'MacBook Air');
    assert.match(created.provenance.connection_id, /^[a-f0-9-]{36}$/);

    // 4. Retrying the same operation_id returns the exact same note_id, revision, and cursor without duplicates.
    const retried = onlyText(await writeOnly.call('create_synced_note', {
      text: 'Drafted from MacBook Air agent.',
      operation_id: operationId,
      created_at: sourceCreatedAt,
      capture_zone: 'Europe/Zagreb',
    }));
    assert.deepEqual(retried, created);

    // Reusing operation_id with different text fails without leaking or overwriting.
    const mismatch = await writeOnly.call('create_synced_note', {
      text: 'Different text',
      operation_id: operationId,
      created_at: sourceCreatedAt,
      capture_zone: 'Europe/Zagreb',
    });
    assert.equal(mismatch.isError, true);

    // Reusing operation_id from a different write connection fails.
    const otherWriter = await authorize(t, worker, registration, 'notes:synced-query notes:synced-write');
    assert.deepEqual((await otherWriter.client.listTools()).tools.map(({ name }) => name).sort(),
      ['create_synced_note', 'edit_synced_note', 'get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
    const crossConnConflict = await otherWriter.call('create_synced_note', {
      text: 'Drafted from MacBook Air agent.',
      operation_id: operationId,
      created_at: sourceCreatedAt,
      capture_zone: 'Europe/Zagreb',
    });
    assert.equal(crossConnConflict.isError, true);

    // 5. Created note is returned by /changes?after=<cursor> with provenance metadata.
    const changesResp = await fetchRoute(`${session}/changes?after=${activated.cursor}`, attempt.credential);
    assert.equal(changesResp.status, 200);
    const changesBody = await changesResp.json();
    assert.equal(changesBody.more, false);
    assert.equal(changesBody.cursor, created.cursor);
    assert.equal(changesBody.changes.length, 1);
    assert.deepEqual(changesBody.changes[0], {
      noteId: created.note_id,
      revision: 1,
      text: 'Drafted from MacBook Air agent.',
      provenance: {
        connectionId: created.provenance.connection_id,
        clientName: 'OpenCode · Home server <fixture>',
        label: 'MacBook Air',
        createdAtMs: Date.parse(sourceCreatedAt),
        sourceCreatedAtMs: Date.parse(sourceCreatedAt),
        acceptedAtMs: Date.parse(created.accepted_at),
        captureZone: 'Europe/Zagreb',
      },
    });

    // 6. Created note is immediately readable via request_synced_notes -> list_synced_notes -> get_synced_notes.
    const query = onlyText(await readOnly.call('request_synced_notes', {
      from: '2024-06-15', to: '2024-06-15', time_zone: 'Europe/Zagreb',
    }));
    assert.equal(query.status, 'pending');
    const review = await submitApproval(query.approval_url, { decision: 'review', code: worker.ownerCode });
    assert.equal(review.status, 200);
    const proof = (await review.text()).match(/name="proof" value="([a-f0-9]+)"/)?.[1];
    assert.ok(proof);
    assert.equal((await submitApproval(query.approval_url, { decision: 'approve', proof })).status, 200);

    const listed = onlyText(await readOnly.call('list_synced_notes', {
      execution_id: query.execution_id, include_metadata: true,
    }));
    assert.equal(listed.notes.length, 1);
    assert.equal(listed.notes[0].preview, 'Drafted from MacBook Air agent.');
    assert.equal(listed.notes[0].capture_zone, 'Europe/Zagreb');

    const details = onlyText(await readOnly.call('get_synced_notes', {
      execution_id: query.execution_id, refs: [listed.notes[0].ref],
    }));
    assert.deepEqual(details.notes.map(({ text }) => text), ['Drafted from MacBook Air agent.']);

    // 7. Android edits and then trashes the pulled agent-created note via live-batches without conflict.
    const editedAtMs = Date.parse('2024-06-15T09:00:00+02:00');
    const editedPayload = JSON.stringify({
      id: created.note_id,
      text: 'Edited on Android phone.',
      formatting: '',
      created_at_ms: Date.parse(sourceCreatedAt),
      updated_at_ms: editedAtMs,
      legacy_saved_time: false,
      zone_id_at_capture: 'Europe/Zagreb',
      history: [
        {
          sequence: 1, group_id: 1, at_ms: Date.parse(sourceCreatedAt), kind: 'insert',
          offset_utf16: 0, removed: '', inserted: 'Drafted from MacBook Air agent.', gap_ms: 3000,
        },
        {
          sequence: 2, group_id: 2, at_ms: editedAtMs, kind: 'replace',
          offset_utf16: 0, removed: 'Drafted from MacBook Air agent.', inserted: 'Edited on Android phone.', gap_ms: 3000,
        },
      ],
    });
    const editResp = await fetchRoute(`${session}/live-batches`, attempt.credential, {
      number: 1, sequence: 1, noteId: created.note_id, offset: 0, part: editedPayload, final: true,
    });
    assert.equal(editResp.status, 200);
    assert.deepEqual(await editResp.json(), { acknowledged: 1 });

    const afterEditChanges = await (await fetchRoute(`${session}/changes?after=${created.cursor}`, attempt.credential)).json();
    assert.equal(afterEditChanges.changes.length, 1);
    assert.equal(afterEditChanges.changes[0].noteId, created.note_id);
    assert.equal(afterEditChanges.changes[0].revision, 2);
    assert.equal(afterEditChanges.changes[0].text, 'Edited on Android phone.');

    const trashResp = await fetchRoute(`${session}/live-batches`, attempt.credential, {
      number: 2, sequence: 2, noteId: created.note_id, offset: 0, part: null, final: true,
    });
    assert.equal(trashResp.status, 200);
    assert.deepEqual(await trashResp.json(), { acknowledged: 2 });

    const afterTrashChanges = await (await fetchRoute(`${session}/changes?after=${afterEditChanges.cursor}`, attempt.credential)).json();
    assert.deepEqual(afterTrashChanges.changes, [{ noteId: created.note_id, revision: 3, deleted: true }]);

    // Retired agent-created note is hidden from list_synced_notes.
    const listedAfterTrash = onlyText(await readOnly.call('list_synced_notes', {
      execution_id: query.execution_id,
    }));
    assert.deepEqual(listedAfterTrash.notes, []);

    // 8. Deactivating the journal blocks further note creation.
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `UPDATE synced_fixture_journals SET active = 0 WHERE journal = '${journal}'`);
    const inactiveResult = await writeOnly.call('create_synced_note', {
      text: 'Should be rejected when inactive',
      operation_id: randomUUID(),
    });
    assert.equal(inactiveResult.isError, true);
  });

test('owner can opt in to notes:synced-write on /authorize consent when client only requests notes:synced-query',
  { timeout: 180000 }, async (t) => {
    const optInJournal = 'release-agent-opt-in-write-journal';
    const worker = await createRehearsal(t, 'wrangler.release-rehearsal.jsonc');
    const fetchRoute = (route, bearer, body) => fetch(worker.origin + stagingPath + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
    await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
      `INSERT INTO synced_fixture_journals (journal, active) VALUES ('${optInJournal}', 0)`);
    await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_JOURNAL: optInJournal });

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
      installationId: attempt.installationId, journalId: optInJournal, credential: attempt.credential, approval,
    })).status, 200);

    const session = `/sessions/${started.requestId}`;
    const emptyCheckpoint = { through: 0, sequence: 0, manifest: hash('staged-text-v1\n') };
    const activated = await (await fetchRoute(`${session}/activation`, attempt.credential, emptyCheckpoint)).json();
    assert.equal(activated.state, 'active');

    const registration = await registerClient(worker.origin);

    // 1. Submitting without grant_write keeps the token strictly read-only.
    const readOnly = await authorize(t, worker, registration, 'notes:synced-query', { offline: true });
    assert.match(readOnly.consentHtml, /<input name="grant_write" type="checkbox" value="1">/);
    assert.doesNotMatch(readOnly.consentHtml, /name="grant_write"[^>]*checked/);
    assert.deepEqual((await readOnly.client.listTools()).tools.map(({ name }) => name).sort(),
      ['get_synced_notes', 'list_synced_notes', 'request_synced_notes']);
    await assert.rejects(
      readOnly.call('create_synced_note', { text: 'Should fail', operation_id: randomUUID() }),
      /Tool create_synced_note not found/,
    );
    await assert.rejects(
      readOnly.call('edit_synced_note', {
        note_id: 'missing', base_revision: 1, text: 'Should fail', operation_id: randomUUID(),
      }),
      /Tool edit_synced_note not found/,
    );

    // 2. Submitting with grant_write=1 grants notes:synced-write even though the client only requested notes:synced-query.
    const optedIn = await authorize(t, worker, registration, 'notes:synced-query', {
      offline: true,
      connectionLabel: 'Antigravity Mac',
      grantWrite: true,
    });
    assert.match(optedIn.consentHtml, /<input name="grant_write" type="checkbox" value="1">/);
    assert.doesNotMatch(optedIn.consentHtml, /name="grant_write"[^>]*checked/);
    assert.deepEqual((await optedIn.client.listTools()).tools.map(({ name }) => name).sort(),
      ['create_synced_note', 'edit_synced_note', 'get_synced_notes', 'list_synced_notes', 'request_synced_notes']);

    const created = onlyText(await optedIn.call('create_synced_note', {
      text: 'Created after consent opt-in.',
      operation_id: randomUUID(),
    }));
    assert.match(created.note_id, /^[a-f0-9-]{36}$/);
    assert.equal(created.revision, 1);
    assert.equal(created.provenance.label, 'Antigravity Mac');

    // 3. Refreshing the token preserves notes:synced-write.
    const refreshResp = await fetch(`${worker.origin}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: registration.clientId,
        refresh_token: optedIn.tokens.refresh_token,
        resource: `${worker.origin}/mcp`,
      }),
    });
    assert.equal(refreshResp.status, 200);
    const refreshedTokens = await refreshResp.json();
    assert.ok(refreshedTokens.access_token);

    const refreshed = await authorizeTools(t, worker, refreshedTokens.access_token);
    assert.deepEqual((await refreshed.client.listTools()).tools.map(({ name }) => name).sort(),
      ['create_synced_note', 'edit_synced_note', 'get_synced_notes', 'list_synced_notes', 'request_synced_notes']);

    const createdAfterRefresh = onlyText(await refreshed.call('create_synced_note', {
      text: 'Created after token refresh.',
      operation_id: randomUUID(),
    }));
    assert.match(createdAfterRefresh.note_id, /^[a-f0-9-]{36}$/);
    assert.equal(createdAfterRefresh.revision, 1);
    assert.equal(createdAfterRefresh.provenance.label, 'Antigravity Mac');
  });
