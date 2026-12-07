export function acceptedWrites(events: string, source: 'activation' | 'old-phone' | 'replacement' = 'activation') {
  // The old staging client does not read a newer revision or send a base. Its
  // last accepted revision is the only one it could have edited. Record the
  // conflict so retries can resolve the batch without publishing stale text.
  const expected = source === 'old-phone'
    ? `CASE WHEN i.has_requested_base = 1 THEN i.requested_base ELSE (SELECT max(o.result_revision) FROM operations o
        WHERE o.journal = ?1 AND o.note_id = i.note_id AND o.accepted = 1
          AND (o.client = 'migration' OR (o.operation_kind = 'create' AND o.client LIKE 'agent:%'))) END`
    : source === 'replacement' ? 'i.requested_base' : 'NULL';
  return `WITH incoming AS (${events}),
    versions AS (
      SELECT i.*, (SELECT max(o.result_revision) FROM operations o
        WHERE o.journal = ?1 AND o.note_id = i.note_id AND o.accepted = 1) AS previous,
        (SELECT r.revision FROM retired_notes r WHERE r.journal = ?1 AND r.note_id = i.note_id) AS retired,
        ${expected} AS expected
      FROM incoming i
    ), outcome AS (
      SELECT *, retired IS NULL AND previous IS expected AS accept FROM versions
    )
    INSERT INTO operations (journal, note_id, operation_id, client, base_revision, incoming_text,
      accepted, result_revision, result_text, cursor, operation_kind, created_at_ms, edited_at_ms,
      capture_zone, migration_first_batch, migration_last_batch, deleted_revision)
    SELECT ?1, note_id, session_id || ':' || event_number, ${source === 'replacement' ? 'session_id' : "'migration'"}, expected,
      coalesce(text, ''), accept,
      CASE WHEN accept THEN coalesce(previous, 0) + 1 ELSE coalesce(retired, previous) END,
      CASE WHEN accept THEN coalesce(text, '') END,
      CASE WHEN accept THEN
        printf('%s-%s-4%s-8%s-%s', lower(hex(randomblob(4))), lower(hex(randomblob(2))),
          substr(lower(hex(randomblob(2))), 1, 3), substr(lower(hex(randomblob(2))), 1, 3), lower(hex(randomblob(6)))) END,
      CASE WHEN text IS NULL THEN 'delete' ELSE 'save' END, created_at_ms, edited_at_ms, capture_zone,
      CASE WHEN text IS NOT NULL THEN first_batch END,
      CASE WHEN text IS NOT NULL THEN last_batch END, retired
    FROM outcome WHERE true ORDER BY event_number
    ON CONFLICT (journal, operation_id) DO NOTHING`;
}
