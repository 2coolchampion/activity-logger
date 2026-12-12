import { z } from 'zod';
import { readMigrationPayloads, type MigrationPayloadRef } from './migration-payload';

interface FeedRow extends MigrationPayloadRef {
  note_id: string;
  revision: number;
  text: string | null;
  cursor: string | null;
  operation_kind?: string | null;
  created_at_ms?: number | null;
  edited_at_ms?: number | null;
  capture_zone?: string | null;
  created_by_connection?: string | null;
  created_by_client?: string | null;
  created_by_label?: string | null;
  accepted_at_ms?: number | null;
  source_created_at_ms?: number | null;
}

const uuid = z.uuid();
const detailColumns = `o.operation_id, o.operation_kind, o.migration_first_batch, o.migration_last_batch,
  o.created_at_ms, o.edited_at_ms, o.capture_zone, o.created_by_connection, o.created_by_client,
  o.created_by_label, o.accepted_at_ms, o.source_created_at_ms`;

export async function readAcceptedChanges(db: D1Database, journalId: string, query: URLSearchParams, view: 'full' | 'summary' = 'full') {
  const after = query.get('after');
  const limit = Number(query.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: 'invalid_limit' } as const;
  if (after !== null && !uuid.safeParse(after).success) return { error: 'invalid_cursor' } as const;
  // Resolve the checkpoint and read the page in one SQLite statement so compaction
  // can't remove changes while a reader is between those two steps.
  const { results } = await db.prepare(`WITH floor AS (
      SELECT sequence, cursor FROM fixture_feed_floor WHERE journal = ?1
    ), checkpoint AS (
      SELECT CASE WHEN ?2 IS NULL AND NOT EXISTS (SELECT 1 FROM floor) THEN 0
        ELSE coalesce((SELECT sequence FROM fixture_feed WHERE journal = ?1 AND cursor = ?2),
          (SELECT sequence FROM floor WHERE cursor = ?2)) END AS after_sequence
    ), page AS (
      SELECT * FROM fixture_feed WHERE journal = ?1 AND sequence > (SELECT after_sequence FROM checkpoint)
      ORDER BY sequence LIMIT ?3
    )
    SELECT checkpoint.after_sequence, EXISTS (
      SELECT 1 FROM operations WHERE journal = ?1 AND cursor = ?2 AND accepted = 1
    ) AS known_cursor, page.*${view === 'full' ? `, ${detailColumns}` : ''}
    FROM checkpoint LEFT JOIN page ON true
    ${view === 'full' ? 'LEFT JOIN operations o ON o.sequence = page.sequence AND o.journal = page.journal' : ''}
    ORDER BY page.sequence`)
    .bind(journalId, after, limit + 1).all<FeedRow & { after_sequence: number | null; known_cursor: number }>();
  const position = results[0];
  if (!position) throw new Error('Accepted feed position is missing');
  if (position.after_sequence === null) {
    return { error: after === null || position.known_cursor ? 'resync_required' : 'invalid_cursor' } as const;
  }
  const items = results.filter((row) => row.cursor !== null);
  const page = items.slice(0, limit);
  return {
    changes: await acceptedChanges(db, page),
    cursor: page.at(-1)?.cursor ?? after,
    more: items.length > limit,
  };
}

export async function readAcceptedSnapshot(db: D1Database, journalId: string, view: 'full' | 'summary' = 'full') {
  // D1 batches are transactions. Notes, retired identities and the checkpoint
  // describe the same journal state even if other clients write concurrently.
  const [active, retired, checkpoint] = await db.batch<FeedRow>([
    db.prepare(`WITH versions AS (
      SELECT note_id, result_revision AS revision, result_text AS text,
        ${view === 'full' ? `${detailColumns},` : ''}
        row_number() OVER (PARTITION BY note_id ORDER BY result_revision DESC) AS position
      FROM operations AS o WHERE journal = ?1 AND accepted = 1 AND NOT EXISTS (
        SELECT 1 FROM retired_notes WHERE journal = o.journal AND note_id = o.note_id
      )
    ) SELECT * FROM versions WHERE position = 1 ORDER BY note_id`).bind(journalId),
    db.prepare('SELECT note_id, revision FROM retired_notes WHERE journal = ? ORDER BY note_id').bind(journalId),
    db.prepare(`SELECT coalesce((SELECT cursor FROM fixture_feed WHERE journal = ?1 ORDER BY sequence DESC LIMIT 1),
      (SELECT cursor FROM fixture_feed_floor WHERE journal = ?1)) AS cursor`).bind(journalId),
  ]);
  const position = checkpoint?.results[0];
  if (!active || !retired || !position) throw new Error('Accepted snapshot batch is incomplete');
  return {
    notes: await acceptedChanges(db, active.results),
    retired: retired.results.map((row) => tombstone(row.note_id, row.revision)),
    cursor: position.cursor,
  };
}

async function acceptedChanges(db: D1Database, rows: FeedRow[]) {
  const migrations = await readMigrationPayloads(db, rows);
  return rows.map((row, index) => acceptedChange(row, migrations.get(index)));
}

export function acceptedChange(row: FeedRow, migration?: unknown) {
  if (row.text === null) return tombstone(row.note_id, row.revision);

  const provenance = row.created_by_connection ? (
    row.operation_kind === 'edit' ? {
      connectionId: row.created_by_connection,
      clientName: row.created_by_client ?? null,
      label: row.created_by_label ?? null,
      createdAtMs: row.created_at_ms ?? null,
      editedAtMs: row.edited_at_ms ?? null,
      sourceEditedAtMs: row.source_created_at_ms ?? null,
      acceptedAtMs: row.accepted_at_ms ?? null,
      captureZone: row.capture_zone ?? null,
    } : {
      connectionId: row.created_by_connection,
      clientName: row.created_by_client ?? null,
      label: row.created_by_label ?? null,
      createdAtMs: row.created_at_ms ?? null,
      sourceCreatedAtMs: row.source_created_at_ms ?? null,
      acceptedAtMs: row.accepted_at_ms ?? null,
      captureZone: row.capture_zone ?? null,
    }
  ) : undefined;
  return {
    noteId: row.note_id,
    revision: row.revision,
    text: row.text,
    ...(migration ? { migration } : {}),
    ...(provenance ? { provenance } : {}),
  };
}

export function tombstone(noteId: string, revision: number) {
  return { noteId, revision, deleted: true };
}
