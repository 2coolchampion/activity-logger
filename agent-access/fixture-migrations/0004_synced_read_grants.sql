CREATE TABLE synced_read_grants (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  connection TEXT NOT NULL,
  journal TEXT NOT NULL REFERENCES synced_fixture_journals (journal),
  dataset TEXT NOT NULL CHECK (dataset = 'synced-text'),
  label TEXT NOT NULL,
  approved_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms - approved_at_ms = 2592000000),
  revoked_at_ms INTEGER
);

CREATE INDEX synced_read_grant_lookup
  ON synced_read_grants (owner, connection, journal, dataset, expires_at_ms) WHERE revoked_at_ms IS NULL;

-- Queries approved before this migration keep their one-run authorization.
ALTER TABLE synced_query_requests ADD COLUMN grant_id TEXT REFERENCES synced_read_grants (id);

-- This fixture flag models suspension at cutover and stays set after a return to local use.
ALTER TABLE synced_fixture_journals ADD COLUMN legacy_suspended INTEGER NOT NULL DEFAULT 0
  CHECK (legacy_suspended IN (0, 1));
