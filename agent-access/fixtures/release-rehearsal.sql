-- Synthetic inputs for the local release-routing rehearsal only.
INSERT INTO synced_fixture_journals (journal, active) VALUES
  ('release-rehearsal-journal', 1), ('release-rehearsal-staged', 0), ('another-rehearsal-journal', 1);

WITH seed(journal, id, note, body, date_at) AS (VALUES
  ('release-rehearsal-journal', 'one', 'note-b', 'Saved the release rehearsal bike ride.', '2026-11-28T16:30:00Z'),
  ('release-rehearsal-journal', 'two', 'note-a', 'Saved the release rehearsal lunch.', '2026-11-28T11:00:00Z'),
  ('release-rehearsal-journal', 'outside', 'note-c', 'Saved outside the approved dates.', '2026-11-29T10:00:00Z'),
  ('release-rehearsal-staged', 'staged', 'note-b', 'Private text from an inactive journal.', '2026-11-28T16:30:00Z'),
  ('another-rehearsal-journal', 'other', 'note-b', 'Saved text from another active journal.', '2026-11-28T16:30:00Z')
)
INSERT INTO operations (journal, operation_id, client, note_id, incoming_text, accepted,
  result_revision, result_text, cursor, created_at_ms, capture_zone)
SELECT journal, id, 'release-rehearsal', note, body, 1, 1, body,
  'rehearsal-' || id, unixepoch(date_at) * 1000, 'UTC' FROM seed;
