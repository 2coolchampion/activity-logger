-- Enrollment is private to the activated migration fixture. Neither browser
-- handoff proofs nor installation credentials are stored in the clear.
CREATE TABLE replacement_requests (
  id TEXT PRIMARY KEY NOT NULL,
  journal TEXT NOT NULL REFERENCES migration_fixture_activation(journal),
  installation_id TEXT NOT NULL,
  attempt_hash TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  review_hash TEXT,
  owner TEXT,
  approval_hash TEXT,
  approval_expires_at_ms INTEGER
);

CREATE INDEX replacement_request_expiry ON replacement_requests (expires_at_ms);

CREATE TABLE replacement_installations (
  journal TEXT NOT NULL REFERENCES migration_fixture_activation(journal),
  installation_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  credential_hash TEXT NOT NULL UNIQUE,
  stream_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (journal, installation_id)
);

-- A note's recorded times belong to the phone. Record cloud acceptance
-- separately. The acceptance time of a pre-existing operation stays unknown.
ALTER TABLE operations ADD COLUMN accepted_at_ms INTEGER;

CREATE TRIGGER record_fixture_acceptance_time AFTER INSERT ON operations
WHEN new.accepted = 1
BEGIN
  UPDATE operations SET accepted_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE sequence = new.sequence;
END;

-- Accepted operations refer directly to the installation's stored fragments.
CREATE TRIGGER replacement_batch_keep_insert BEFORE INSERT ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM replacement_installations WHERE stream_id = new.session_id)
  AND EXISTS (SELECT 1 FROM staged_text_batches WHERE session_id = new.session_id AND batch_number = new.batch_number)
BEGIN
  SELECT RAISE(ABORT, 'sealed replacement batch');
END;

CREATE TRIGGER replacement_batch_keep_update BEFORE UPDATE OF request_body ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM replacement_installations WHERE stream_id = old.session_id)
BEGIN
  SELECT RAISE(ABORT, 'sealed replacement batch');
END;

CREATE TRIGGER replacement_batch_keep_delete BEFORE DELETE ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM replacement_installations WHERE stream_id = old.session_id)
BEGIN
  SELECT RAISE(ABORT, 'sealed replacement batch');
END;
