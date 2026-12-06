-- Unsealed release stages can be discarded. Keep enough authorization to
-- confirm that cancellation after a lost reply without reserving the journal.
CREATE TABLE release_stage_cancellations (
  session_id TEXT NOT NULL PRIMARY KEY REFERENCES migration_fixture_finishes(session_id),
  journal TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  owner TEXT NOT NULL
);
