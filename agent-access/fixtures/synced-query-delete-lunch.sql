-- Simulate a current note withdrawal in the disposable fixture, leaving its accepted history intact.
INSERT INTO synced_fixture_deleted_notes (journal, note_id)
VALUES ('synthetic-walk', '10000000-0000-4000-8000-000000000021');
