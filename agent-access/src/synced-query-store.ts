import { fixtureJournal } from './fixture-journal';

export const syncedScope = 'notes:synced-query';
export const approvalPath = '/owner/synced-query/';
export const approvalWindowMs = 10 * 60 * 1000;
const executionWindowMs = 15 * 60 * 1000;
const dataset = 'synced-text';
const activeJournal = `EXISTS (SELECT 1 FROM synced_fixture_journals j WHERE j.journal = q.journal AND j.active = 1)`;
const availableNote = `NOT EXISTS (
  SELECT 1 FROM synced_fixture_deleted_notes d WHERE d.journal = o.journal AND d.note_id = o.note_id COLLATE NOCASE
) AND NOT EXISTS (
  SELECT 1 FROM retired_notes r WHERE r.journal = o.journal AND r.note_id = o.note_id
)`;

export type Connection = { id: string; label: string };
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
};

type Item = {
  ref: string;
  cursor: string;
  date_at_ms: number;
  created_at_ms: number | null;
  edited_at_ms: number | null;
  capture_zone: string | null;
};

const availableRequest = `q.id = ?1 AND q.owner = ?2 AND q.connection = ?3 AND q.dataset = '${dataset}'
    AND q.journal = '${fixtureJournal}' AND q.expires_at_ms > ?4 AND ${activeJournal}`;

export async function makeRequest(db: D1Database, owner: string, connection: Connection, scope: Scope) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM synced_query_requests WHERE expires_at_ms <= ?').bind(now),
    db.prepare(`INSERT INTO synced_query_requests
      (id, owner, connection, connection_label, journal, dataset, time_field, from_at_ms, to_at_ms,
        time_zone, from_display, to_display, whole_days, status, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .bind(id, owner, connection.id, connection.label, fixtureJournal, dataset, scope.field, scope.fromMs,
        scope.toMs, scope.zone, scope.fromDisplay, scope.toDisplay, Number(scope.wholeDays), now + approvalWindowMs),
  ]);
  return id;
}

export function ownerReview(db: D1Database, owner: string, id: string) {
  return db.prepare(`SELECT q.* FROM synced_query_requests q
    WHERE q.id = ? AND q.owner = ? AND q.dataset = ? AND q.journal = ?
      AND q.status = 'pending' AND q.expires_at_ms > ? AND ${activeJournal}`)
    .bind(id, owner, dataset, fixtureJournal, Date.now()).first<StoredQuery>();
}

export async function ownerDecision(db: D1Database, owner: string, id: string, status: 'approved' | 'denied') {
  const now = Date.now();
  const result = await db.prepare(`UPDATE synced_query_requests AS q SET status = ?, expires_at_ms = ?
    WHERE q.id = ? AND q.owner = ? AND q.dataset = ? AND q.journal = ?
      AND q.status = 'pending' AND q.expires_at_ms > ? AND ${activeJournal}`)
    .bind(status, now + approvalWindowMs, id, owner, dataset, fixtureJournal, now).run();
  return result.meta.changes === 1;
}

// Marking an approved request and freezing its accepted revisions run in one D1 transaction.
// Only the winning start's materialization ID can populate the snapshot, including an empty one.
export async function startExecution(db: D1Database, owner: string, connection: Connection, id: string, now: number) {
  const marker = crypto.randomUUID();
  await db.batch([
    db.prepare(`UPDATE synced_query_requests AS q
      SET status = 'executed', expires_at_ms = ?5, materialization_id = ?6
      WHERE ${availableRequest} AND q.status = 'approved'`)
      .bind(id, owner, connection.id, now, now + executionWindowMs, marker),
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
  db: D1Database, owner: string, connection: Connection, id: string, now: number, cursor: string | undefined, limit: number,
) {
  const args = [id, owner, connection.id, now] as const;
  // A previously issued cursor still resolves to its frozen position if that note is withdrawn.
  // Filter current visibility before limiting so hidden positions do not affect page size or continuations.
  const [request, page] = await db.batch<StoredQuery | (Item & { preview: string })>([
    db.prepare(`SELECT q.status, q.time_zone FROM synced_query_requests q
      WHERE ${availableRequest}
        AND (?5 IS NULL OR EXISTS (SELECT 1 FROM synced_query_items WHERE request_id = q.id AND cursor = ?5))`)
      .bind(...args, cursor ?? null),
    db.prepare(`SELECT i.ref, i.cursor, i.date_at_ms, o.created_at_ms, o.edited_at_ms, o.capture_zone,
        substr(o.result_text, 1, 100) AS preview
      FROM synced_query_requests q
      JOIN synced_query_items i ON i.request_id = q.id
      JOIN operations o ON o.sequence = i.sequence AND o.journal = q.journal
      WHERE ${availableRequest} AND q.status = 'executed' AND ${availableNote}
        AND i.position > CASE WHEN ?5 IS NULL THEN 0
          ELSE (SELECT position FROM synced_query_items WHERE request_id = q.id AND cursor = ?5) END
      ORDER BY i.position LIMIT ?6`)
      .bind(...args, cursor ?? null, limit + 1),
  ]);
  return {
    request: request.results[0] as Pick<StoredQuery, 'status' | 'time_zone'> | undefined,
    items: page.results as (Item & { preview: string })[],
  };
}

export async function readExecution(
  db: D1Database, owner: string, connection: Connection, id: string, now: number, refs: string[],
) {
  const { results } = await db.prepare(`SELECT i.ref, i.cursor, i.date_at_ms,
      o.created_at_ms, o.edited_at_ms, o.capture_zone, o.result_text AS text
    FROM synced_query_requests q
    JOIN synced_query_items i ON i.request_id = q.id
    JOIN operations o ON o.sequence = i.sequence AND o.journal = q.journal
    WHERE ${availableRequest} AND q.status = 'executed' AND ${availableNote}
      AND i.ref IN (SELECT value FROM json_each(?5))`)
    .bind(id, owner, connection.id, now, JSON.stringify(refs)).all<Item & { text: string }>();
  return new Map(results.map((item) => [item.ref, item]));
}
