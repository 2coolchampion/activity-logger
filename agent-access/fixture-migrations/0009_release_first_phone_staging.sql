-- Release rehearsals can provision one private, inactive stage per journal.
CREATE TABLE release_stage_requests (
  journal TEXT NOT NULL,
  id TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  attempt_hash TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  owner TEXT,
  approval_hash TEXT,
  approval_expires_at_ms INTEGER
);

CREATE TABLE release_stage_installations (
  journal TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  attempt_hash TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE
);
