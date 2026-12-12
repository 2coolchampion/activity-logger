export const syncedScope = 'notes:synced-query';
export const syncedWriteScope = 'notes:synced-write';
export const approvalPath = '/owner/synced-query/';
export const grantPath = '/owner/synced-read-grants';
export const approvalWindowMs = 10 * 60 * 1000;
const grantLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const executionWindowMs = 15 * 60 * 1000;
const dataset = 'synced-text';
const activeJournal = `EXISTS (SELECT 1 FROM synced_fixture_journals j WHERE j.journal = q.journal AND j.active = 1)`;
const availableNote = `NOT EXISTS (
  SELECT 1 FROM synced_fixture_deleted_notes d WHERE d.journal = o.journal AND d.note_id = o.note_id COLLATE NOCASE
) AND NOT EXISTS (
  SELECT 1 FROM retired_notes r WHERE r.journal = o.journal AND r.note_id = o.note_id
)`;

export type Connection = {
  id: string;
  label: string;
  clientName?: string;
  ownerLabel?: string | null;
};
export type SyncedJournal = {
  db: D1Database; journal: string;
  postgres?: SyncedStore;
};

type CreatedSyncedNote = {
  note_id: string;
  result_revision: number;
  cursor: string;
  created_at_ms: number;
  accepted_at_ms: number;
  source_created_at_ms: number | null;
  capture_zone: string;
  created_by_connection: string;
  created_by_client: string;
  created_by_label: string | null;
};

export type CreateSyncedNoteOutcome =
  | { status: 'created'; note: CreatedSyncedNote }
  | { status: 'inactive' }
  | { status: 'conflict' };

type EditedSyncedNote = {
  note_id: string;
  base_revision: number;
  result_revision: number;
  cursor: string;
  edited_at_ms: number;
  accepted_at_ms: number;
  source_created_at_ms: number | null;
  created_by_connection: string;
  created_by_client: string;
  created_by_label: string | null;
};

export type EditSyncedNoteOutcome =
  | { status: 'edited'; note: EditedSyncedNote }
  | { status: 'conflict'; note_id: string; current_revision: number }
  | { status: 'retired'; note_id: string; deleted_revision: number }
  | { status: 'not_found' }
  | { status: 'inactive' }
  | { status: 'operation_conflict' };
export type Scope = {
  field: 'created_at' | 'edited_at';
  zone: string;
  fromMs: number;
  toMs: number;
  fromDisplay: string;
  toDisplay: string;
  wholeDays: boolean;
};

type Status = 'pending' | 'approved' | 'denied' | 'executed';
type StoredQuery = {
  status: Status;
  time_field: Scope['field'];
  time_zone: string;
  from_at_ms: number;
  to_at_ms: number;
  from_display: string;
  to_display: string;
  whole_days: number;
  connection_label: string;
  credential_expires_at_ms: number | null;
};

type Item = {
  ref: string;
  cursor: string;
  date_at_ms: number;
  created_at_ms: number | null;
  edited_at_ms: number | null;
  capture_zone: string | null;
  note_id: string;
  result_revision: number;
};

type Grant = {
  id: string;
  label: string;
  approved_at_ms: number;
  expires_at_ms: number;
};

const activeGrant = 'g.revoked_at_ms IS NULL AND g.expires_at_ms > ?4';
const grantScope = `g.owner = q.owner AND g.connection = q.connection
  AND g.journal = q.journal AND g.dataset = q.dataset`;

const availableRequest = `q.id = ?1 AND q.owner = ?2 AND q.connection = ?3 AND q.dataset = '${dataset}'
    AND q.journal = ?5 AND q.expires_at_ms > ?4 AND ${activeJournal}
    AND (q.grant_id IS NULL OR EXISTS (SELECT 1 FROM synced_read_grants g
      WHERE g.id = q.grant_id AND ${grantScope} AND ${activeGrant}))`;

export async function makeRequest(
  { db, journal }: SyncedJournal, owner: string, connection: Connection, scope: Scope, credentialExpiresAtMs: number | null,
) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const [, , inserted] = await db.batch<{ status: 'pending' | 'approved' }>([
    db.prepare('DELETE FROM synced_query_requests WHERE expires_at_ms <= ?').bind(now),
    db.prepare(`WITH current_grant AS (
        SELECT g.id FROM synced_read_grants g JOIN synced_fixture_journals j ON j.journal = g.journal
        WHERE g.owner = ?2 AND g.connection = ?3 AND g.journal = ?15 AND g.dataset = '${dataset}'
          AND ${activeGrant} AND j.active = 1
      ), selected AS (SELECT (SELECT id FROM current_grant) AS grant_id)
      INSERT INTO synced_query_requests
        (id, owner, connection, connection_label, journal, dataset, time_field, from_at_ms, to_at_ms,
          time_zone, from_display, to_display, whole_days, status, expires_at_ms, grant_id, credential_expires_at_ms)
      SELECT ?1, ?2, ?3, ?5, ?15, '${dataset}', ?6, ?7, ?8, ?9, ?10, ?11, ?12,
        CASE WHEN grant_id IS NULL THEN 'pending' ELSE 'approved' END, ?13, grant_id, ?14 FROM selected`)
      .bind(id, owner, connection.id, now, connection.label, scope.field, scope.fromMs, scope.toMs,
        scope.zone, scope.fromDisplay, scope.toDisplay, Number(scope.wholeDays), now + approvalWindowMs, credentialExpiresAtMs, journal),
    db.prepare('SELECT status FROM synced_query_requests WHERE id = ?').bind(id),
  ]);
  const row = inserted?.results[0];
  if (!row) throw new Error('Synced query request status is missing');
  return { id, status: row.status };
}

const pendingRequest = `q.id = ?1 AND q.owner = ?2 AND q.dataset = '${dataset}' AND q.journal = ?4
  AND q.status = 'pending' AND q.expires_at_ms > ?3 AND ${activeJournal}`;

export function ownerReview({ db, journal }: SyncedJournal, owner: string, id: string) {
  return db.prepare(`SELECT q.* FROM synced_query_requests q WHERE ${pendingRequest}`)
    .bind(id, owner, Date.now(), journal).first<StoredQuery>();
}

export async function ownerDecision({ db, journal }: SyncedJournal, owner: string, id: string, status: 'approved' | 'denied') {
  const now = Date.now();
  const result = await db.prepare(`UPDATE synced_query_requests AS q SET status = ?5, expires_at_ms = ?6
    WHERE ${pendingRequest}`).bind(id, owner, now, journal, status, now + approvalWindowMs).run();
  return result.meta.changes === 1;
}

export function grantDeadline(approvalTime: number) {
  return approvalTime + grantLifetimeMs;
}

export async function grantReadAccess({ db, journal }: SyncedJournal, owner: string, requestId: string) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = grantDeadline(now);
  // The pending decision and its grant commit together. The same D1 write lock
  // also prevents two pending requests creating overlapping grants for one connection.
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO synced_read_grants (id, owner, connection, journal, dataset, label, approved_at_ms, expires_at_ms)
      SELECT ?5, q.owner, q.connection, q.journal, q.dataset, q.connection_label, ?3, ?6
      FROM synced_query_requests q WHERE ${pendingRequest} AND q.credential_expires_at_ms >= ?6
        AND NOT EXISTS (SELECT 1 FROM synced_read_grants g WHERE ${grantScope}
          AND g.revoked_at_ms IS NULL AND g.expires_at_ms > ?3)`)
      .bind(requestId, owner, now, journal, id, expiresAt),
    db.prepare(`UPDATE synced_query_requests AS q SET status = 'approved', expires_at_ms = ?6, grant_id = ?5
      WHERE ${pendingRequest} AND EXISTS (SELECT 1 FROM synced_read_grants g WHERE g.id = ?5 AND ${grantScope})`)
      .bind(requestId, owner, now, journal, id, now + approvalWindowMs),
  ]);
  if (!inserted) throw new Error('Synced read grant insertion result is missing');
  return inserted.meta.changes === 1 ? expiresAt : null;
}

const ownerGrant = `owner = ?1 AND journal = ?3 AND dataset = '${dataset}'
  AND revoked_at_ms IS NULL AND expires_at_ms > ?2`;

export async function listGrants({ db, journal }: SyncedJournal, owner: string) {
  const { results } = await db.prepare(`SELECT id, label, approved_at_ms, expires_at_ms FROM synced_read_grants
    WHERE ${ownerGrant} ORDER BY approved_at_ms DESC, id`).bind(owner, Date.now(), journal).all<Grant>();
  return results;
}

export async function renameGrant({ db, journal }: SyncedJournal, owner: string, id: string, label: string) {
  const result = await db.prepare(`UPDATE synced_read_grants SET label = ?5 WHERE ${ownerGrant} AND id = ?4`)
    .bind(owner, Date.now(), journal, id, label).run();
  return result.meta.changes === 1;
}

export async function revokeGrant({ db, journal }: SyncedJournal, owner: string, id: string) {
  const result = await db.prepare(`UPDATE synced_read_grants SET revoked_at_ms = ?2 WHERE ${ownerGrant} AND id = ?4`)
    .bind(owner, Date.now(), journal, id).run();
  return result.meta.changes === 1;
}

// Marking an approved request and freezing its accepted revisions run in one D1 transaction.
// Only the winning start's materialization ID can populate the snapshot, including an empty one.
export async function startExecution({ db, journal }: SyncedJournal, owner: string, connection: Connection, id: string, now: number) {
  const marker = crypto.randomUUID();
  await db.batch([
    db.prepare(`UPDATE synced_query_requests AS q
      SET status = 'executed', expires_at_ms = ?6, materialization_id = ?7
      WHERE ${availableRequest} AND q.status = 'approved'`)
      .bind(id, owner, connection.id, now, journal, now + executionWindowMs, marker),
    db.prepare(`INSERT INTO synced_query_items (request_id, position, sequence, ref, cursor, date_at_ms)
      WITH accepted AS (
        SELECT o.sequence, o.note_id, o.journal, q.from_at_ms, q.to_at_ms,
          CASE q.time_field WHEN 'created_at' THEN o.created_at_ms ELSE o.edited_at_ms END AS date_at_ms
        FROM synced_query_requests q JOIN operations o ON o.journal = q.journal
        WHERE q.id = ? AND q.materialization_id = ? AND o.accepted = 1 AND ${availableNote}
          AND o.result_revision = (SELECT latest.result_revision FROM operations latest
            WHERE latest.journal = o.journal AND latest.note_id = o.note_id AND latest.accepted = 1
            ORDER BY latest.result_revision DESC LIMIT 1)
      )
      SELECT ?1, row_number() OVER (ORDER BY date_at_ms DESC, note_id DESC), sequence,
        lower(hex(randomblob(6))), lower(hex(randomblob(16))), date_at_ms
      FROM accepted WHERE date_at_ms >= from_at_ms AND date_at_ms < to_at_ms`).bind(id, marker),
  ]);
}

export async function pageExecution(
  { db, journal }: SyncedJournal, owner: string, connection: Connection, id: string, now: number, cursor: string | undefined, limit: number,
) {
  const args = [id, owner, connection.id, now, journal] as const;
  // A previously issued cursor still resolves to its frozen position if that note is withdrawn.
  // Filter current visibility before limiting so hidden positions do not affect page size or continuations.
  const [request, page] = await db.batch<StoredQuery | (Item & { preview: string })>([
    db.prepare(`SELECT q.status, q.time_zone FROM synced_query_requests q
      WHERE ${availableRequest}
        AND (?6 IS NULL OR EXISTS (SELECT 1 FROM synced_query_items WHERE request_id = q.id AND cursor = ?6))`)
      .bind(...args, cursor ?? null),
    db.prepare(`SELECT i.ref, i.cursor, i.date_at_ms, o.created_at_ms, o.edited_at_ms, o.capture_zone,
        o.note_id, o.result_revision, substr(o.result_text, 1, 100) AS preview
      FROM synced_query_requests q
      JOIN synced_query_items i ON i.request_id = q.id
      JOIN operations o ON o.sequence = i.sequence AND o.journal = q.journal
      WHERE ${availableRequest} AND q.status = 'executed' AND ${availableNote}
        AND i.position > CASE WHEN ?6 IS NULL THEN 0
          ELSE (SELECT position FROM synced_query_items WHERE request_id = q.id AND cursor = ?6) END
      ORDER BY i.position LIMIT ?7`)
      .bind(...args, cursor ?? null, limit + 1),
  ]);
  if (!request || !page) throw new Error('Synced query page batch is incomplete');
  return {
    request: request.results[0] as Pick<StoredQuery, 'status' | 'time_zone'> | undefined,
    items: page.results as (Item & { preview: string })[],
  };
}

export async function readExecution(
  { db, journal }: SyncedJournal, owner: string, connection: Connection, id: string, now: number, refs: string[],
) {
  const { results } = await db.prepare(`SELECT i.ref, i.cursor, i.date_at_ms,
      o.created_at_ms, o.edited_at_ms, o.capture_zone, o.note_id, o.result_revision, o.result_text AS text
    FROM synced_query_requests q
    JOIN synced_query_items i ON i.request_id = q.id
    JOIN operations o ON o.sequence = i.sequence AND o.journal = q.journal
    WHERE ${availableRequest} AND q.status = 'executed' AND ${availableNote}
      AND i.ref IN (SELECT value FROM json_each(?6))`)
    .bind(id, owner, connection.id, now, journal, JSON.stringify(refs)).all<Item & { text: string }>();
  return new Map(results.map((item) => [item.ref, item]));
}

type StoredCreateRow = CreatedSyncedNote & {
  client: string;
  operation_kind: string;
  incoming_text: string;
  journal_active: number;
};

export async function createSyncedNote(
  { db, journal }: SyncedJournal,
  connection: Connection,
  input: {
    operationId: string;
    text: string;
    sourceCreatedAtMs: number | null;
    captureZone: string;
  },
): Promise<CreateSyncedNoteOutcome> {
  const acceptedAtMs = Date.now();
  const createdAtMs = input.sourceCreatedAtMs ?? acceptedAtMs;
  const noteId = crypto.randomUUID();
  const cursor = crypto.randomUUID();
  const client = `agent:${connection.id}`;
  const clientName = connection.clientName ?? connection.label;
  const ownerLabel = connection.ownerLabel ?? null;

  const [, selected] = await db.batch<StoredCreateRow>([
    db.prepare(`INSERT INTO operations (
        journal, note_id, operation_id, client, base_revision, incoming_text,
        accepted, result_revision, result_text, cursor, operation_kind,
        created_at_ms, edited_at_ms, capture_zone,
        created_by_connection, created_by_client, created_by_label,
        accepted_at_ms, source_created_at_ms
      )
      SELECT ?1, ?2, ?3, ?4, NULL, ?5,
        1, 1, ?5, ?6, 'create',
        ?7, NULL, ?8,
        ?9, ?10, ?11,
        ?12, ?13
      WHERE EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1)
      ON CONFLICT (journal, operation_id) DO NOTHING`)
      .bind(
        journal, noteId, input.operationId, client, input.text, cursor,
        createdAtMs, input.captureZone,
        connection.id, clientName, ownerLabel,
        acceptedAtMs, input.sourceCreatedAtMs,
      ),
    db.prepare(`SELECT o.note_id, o.client, o.operation_kind, o.incoming_text, o.result_revision, o.cursor,
        o.created_at_ms, o.capture_zone, o.created_by_connection, o.created_by_client, o.created_by_label,
        o.accepted_at_ms, o.source_created_at_ms,
        EXISTS (SELECT 1 FROM synced_fixture_journals j WHERE j.journal = ?1 AND j.active = 1) AS journal_active
      FROM operations o
      WHERE o.journal = ?1 AND o.operation_id = ?2`)
      .bind(journal, input.operationId),
  ]);

  if (!selected) throw new Error('Synced note creation result is missing');
  const row = selected.results[0];
  if (row?.journal_active !== 1) return { status: 'inactive' };
  if (
    row.client !== client ||
    row.operation_kind !== 'create' ||
    row.incoming_text !== input.text ||
    row.capture_zone !== input.captureZone ||
    row.source_created_at_ms !== input.sourceCreatedAtMs
  ) {
    return { status: 'conflict' };
  }
  return {
    status: 'created',
    note: {
      note_id: row.note_id,
      result_revision: row.result_revision,
      cursor: row.cursor,
      created_at_ms: row.created_at_ms,
      accepted_at_ms: row.accepted_at_ms,
      source_created_at_ms: row.source_created_at_ms,
      capture_zone: row.capture_zone,
      created_by_connection: row.created_by_connection,
      created_by_client: row.created_by_client,
      created_by_label: row.created_by_label,
    },
  };
}

type StoredEditRow = {
  note_id: string;
  client: string;
  operation_kind: string;
  base_revision: number | null;
  incoming_text: string;
  accepted: number;
  result_revision: number | null;
  result_text: string | null;
  cursor: string | null;
  deleted_revision: number | null;
  edited_at_ms: number | null;
  created_by_connection: string | null;
  created_by_client: string | null;
  created_by_label: string | null;
  accepted_at_ms: number | null;
  source_created_at_ms: number | null;
};

export async function editSyncedNote(
  { db, journal }: SyncedJournal,
  connection: Connection,
  input: {
    noteId: string;
    baseRevision: number;
    text: string;
    operationId: string;
    sourceEditedAtMs: number | null;
  },
): Promise<EditSyncedNoteOutcome> {
  const acceptedAtMs = Date.now();
  const editedAtMs = input.sourceEditedAtMs ?? acceptedAtMs;
  const cursor = crypto.randomUUID();
  const client = `agent:${connection.id}`;
  const clientName = connection.clientName ?? connection.label;
  const ownerLabel = connection.ownerLabel ?? null;

  const [, activeCheck, selected] = await db.batch<{ journal_active: number } | StoredEditRow>([
    db.prepare(`WITH latest AS (
        SELECT result_revision, result_text, created_at_ms, capture_zone
        FROM operations
        WHERE journal = ?1 AND note_id = ?2 AND accepted = 1
        ORDER BY result_revision DESC LIMIT 1
      ),
      baseline AS (
        SELECT
          (SELECT result_revision FROM latest) AS revision,
          (SELECT result_text FROM latest) AS text,
          (SELECT created_at_ms FROM latest) AS created_at_ms,
          (SELECT capture_zone FROM latest) AS capture_zone,
          (SELECT revision FROM retired_notes WHERE journal = ?1 AND note_id = ?2) AS retired_revision,
          EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1) AS journal_active
      ),
      decision AS (
        SELECT *,
          journal_active = 1 AND retired_revision IS NULL AND revision IS NOT NULL AND revision = ?5 AS accepts
        FROM baseline
      )
      INSERT INTO operations (
        journal, note_id, operation_id, client, base_revision, incoming_text,
        accepted, result_revision, result_text, cursor, operation_kind, deleted_revision,
        created_at_ms, edited_at_ms, capture_zone,
        created_by_connection, created_by_client, created_by_label,
        accepted_at_ms, source_created_at_ms
      )
      SELECT
        ?1, ?2, ?3, ?4, ?5, ?6,
        accepts,
        CASE WHEN accepts THEN revision + 1 ELSE revision END,
        CASE WHEN accepts THEN ?6 ELSE text END,
        CASE WHEN accepts THEN ?7 ELSE NULL END,
        'edit',
        retired_revision,
        created_at_ms,
        CASE WHEN accepts THEN ?8 ELSE NULL END,
        capture_zone,
        ?9, ?10, ?11,
        ?12, ?13
      FROM decision
      WHERE journal_active = 1 AND (revision IS NOT NULL OR retired_revision IS NOT NULL)
      ON CONFLICT (journal, operation_id) DO NOTHING`)
      .bind(
        journal, input.noteId, input.operationId, client, input.baseRevision, input.text,
        cursor, editedAtMs,
        connection.id, clientName, ownerLabel,
        acceptedAtMs, input.sourceEditedAtMs,
      ),
    db.prepare(`SELECT EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1) AS journal_active`)
      .bind(journal),
    db.prepare(`SELECT note_id, client, operation_kind, base_revision, incoming_text, accepted,
        result_revision, result_text, cursor, deleted_revision, edited_at_ms,
        created_by_connection, created_by_client, created_by_label, accepted_at_ms, source_created_at_ms
      FROM operations
      WHERE journal = ?1 AND operation_id = ?2`)
      .bind(journal, input.operationId),
  ]);

  if (!activeCheck || !selected) throw new Error('Synced note edit batch is incomplete');
  const active = activeCheck.results[0] as { journal_active: number } | undefined;
  if (active?.journal_active !== 1) return { status: 'inactive' };

  const row = selected.results[0] as StoredEditRow | undefined;
  if (!row) return { status: 'not_found' };

  if (
    row.client !== client ||
    row.operation_kind !== 'edit' ||
    row.note_id !== input.noteId ||
    row.base_revision !== input.baseRevision ||
    row.incoming_text !== input.text ||
    row.source_created_at_ms !== input.sourceEditedAtMs
  ) {
    return { status: 'operation_conflict' };
  }

  if (row.deleted_revision !== null) {
    return { status: 'retired', note_id: row.note_id, deleted_revision: row.deleted_revision };
  }

  if (row.result_revision === null) throw new Error('Synced note edit result revision is missing');
  if (row.accepted !== 1) {
    return {
      status: 'conflict',
      note_id: row.note_id,
      current_revision: row.result_revision,
    };
  }

  if (row.cursor === null || row.edited_at_ms === null || row.accepted_at_ms === null ||
      row.created_by_connection === null || row.created_by_client === null) {
    throw new Error('Accepted synced note edit metadata is incomplete');
  }
  return {
    status: 'edited',
    note: {
      note_id: row.note_id,
      base_revision: row.base_revision,
      result_revision: row.result_revision,
      cursor: row.cursor,
      edited_at_ms: row.edited_at_ms,
      accepted_at_ms: row.accepted_at_ms,
      source_created_at_ms: row.source_created_at_ms,
      created_by_connection: row.created_by_connection,
      created_by_client: row.created_by_client,
      created_by_label: row.created_by_label,
    },
  };
}

export const legacySyncedStore = {
  ownerReview, ownerDecision, grantReadAccess, listGrants, renameGrant, revokeGrant,
  makeRequest, startExecution, pageExecution, readExecution, createSyncedNote, editSyncedNote,
};
export type SyncedStore = typeof legacySyncedStore;
