-- Synthetic only. Read mode is staged (inactive) unless the fixture manifest says otherwise.
INSERT INTO synced_fixture_journals (journal, active)
VALUES ('synthetic-walk', 1), ('synthetic-staged', 0);

WITH seed(journal, suffix, note_suffix, body, created, edited, zone) AS (VALUES
  ('synthetic-walk', '22', '22', 'Picked up the bike.',
    '2026-12-01T10:00:00Z', '2026-12-01T12:00:00Z', 'Europe/Zagreb'),
  ('synthetic-walk', '21', '21', 'Packed lunch.', '2026-12-01T10:00:00Z', NULL, 'UTC'),
  ('synthetic-staged', '60', '22', 'Private staged text.', '2026-12-01T10:00:00Z',
    '2026-12-01T12:00:00Z', 'Europe/Zagreb'),
  -- Spring local day (23 hours): [2026-03-28 23:00Z, 2026-03-29 22:00Z).
  ('synthetic-walk', '31', '31', 'Spring just below.', '2026-03-28T22:59:59.999Z', NULL, 'UTC'),
  ('synthetic-walk', '32', '32', 'Spring lower.', '2026-03-28T23:00:00Z', NULL, 'Europe/Zagreb'),
  ('synthetic-walk', '36', '36', 'Spring just above lower.', '2026-03-28T23:00:00.001Z',
    NULL, 'UTC'),
  ('synthetic-walk', '33', '33', 'Spring just below upper.', '2026-03-29T21:59:59.999Z',
    '2026-03-29T22:00:00Z', 'Europe/Zagreb'),
  ('synthetic-walk', '34', '34', 'Spring upper.', '2026-03-29T22:00:00Z',
    '2026-03-28T23:00:00Z', 'UTC'),
  ('synthetic-walk', '35', '35', 'Spring just above.', '2026-03-29T22:00:00.001Z',
    NULL, 'Europe/Zagreb'),
  -- Autumn local day (25 hours): [2026-10-24 22:00Z, 2026-10-25 23:00Z).
  ('synthetic-walk', '41', '41', 'Autumn just below.', '2026-10-24T21:59:59.999Z', NULL, 'UTC'),
  ('synthetic-walk', '42', '42', 'Autumn lower.', '2026-10-24T22:00:00Z', NULL, 'Europe/Zagreb'),
  ('synthetic-walk', '46', '46', 'Autumn just above lower.', '2026-10-24T22:00:00.001Z',
    NULL, 'UTC'),
  ('synthetic-walk', '43', '43', 'Autumn just below upper.', '2026-10-25T22:59:59.999Z',
    NULL, 'Europe/Zagreb'),
  ('synthetic-walk', '44', '44', 'Autumn upper.', '2026-10-25T23:00:00Z', NULL, 'UTC'),
  ('synthetic-walk', '45', '45', 'Autumn just above.', '2026-10-25T23:00:00.001Z',
    NULL, 'Europe/Zagreb'),
  -- UTC day: [2026-04-04 00:00Z, 2026-04-05 00:00Z).
  ('synthetic-walk', '51', '51', 'UTC just below.', '2026-04-03T23:59:59.999Z', NULL, 'UTC'),
  ('synthetic-walk', '52', '52', 'UTC lower.', '2026-04-04T00:00:00Z', NULL, 'Europe/Zagreb'),
  ('synthetic-walk', '56', '56', 'UTC just above lower.', '2026-04-04T00:00:00.001Z',
    NULL, 'UTC'),
  ('synthetic-walk', '53', '53', 'UTC just below upper.', '2026-04-04T23:59:59.999Z', NULL, 'UTC'),
  ('synthetic-walk', '54', '54', 'UTC upper.', '2026-04-05T00:00:00Z',
    '2026-04-04T00:00:00Z', 'Europe/Zagreb'),
  ('synthetic-walk', '55', '55', 'UTC just above.', '2026-04-05T00:00:00.001Z', NULL, 'UTC')
)
INSERT INTO operations (journal, operation_id, client, note_id, base_revision, incoming_text,
  accepted, result_revision, result_text, cursor, created_at_ms, edited_at_ms, capture_zone)
SELECT journal, '20000000-0000-4000-8000-0000000000' || suffix, 'a', '10000000-0000-4000-8000-0000000000' || note_suffix,
  NULL, body, 1, 1, body, '30000000-0000-4000-8000-0000000000' || suffix,
  round(unixepoch(created, 'subsec') * 1000), round(unixepoch(edited, 'subsec') * 1000), zone
FROM seed;
