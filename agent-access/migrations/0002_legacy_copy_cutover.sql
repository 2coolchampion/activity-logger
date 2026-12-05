-- This fence lives with the selected copies so a synced journal route or binding
-- cannot reopen serving or publication after activation.
CREATE TABLE IF NOT EXISTS synced_fixture_legacy_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  suspended INTEGER NOT NULL CHECK (suspended IN (0, 1))
);

INSERT OR IGNORE INTO synced_fixture_legacy_state (id, suspended) VALUES (1, 0);
