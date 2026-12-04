-- Idempotent setup for new and existing disposable NOTES databases.
CREATE TABLE IF NOT EXISTS synced_fixture_legacy_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  suspended INTEGER NOT NULL CHECK (suspended IN (0, 1))
);
INSERT OR IGNORE INTO synced_fixture_legacy_state (id, suspended) VALUES (1, 0);
