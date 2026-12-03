-- Deliberately shares a journal ID and date with the bike note while storing a different copy.
INSERT INTO shared_notes (id, created_at_ms, capture_zone, edited_at_ms, body)
VALUES ('10000000-0000-4000-8000-000000000022',
  unixepoch('2026-12-01T10:00:00Z') * 1000, 'Europe/Zagreb',
  unixepoch('2026-12-01T12:00:00Z') * 1000, 'Legacy selected copy.');
