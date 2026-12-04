-- Only the staging fixture entry point writes these private batch tables.
CREATE TABLE IF NOT EXISTS staged_text_batches (
  session_id TEXT NOT NULL,
  batch_number INTEGER NOT NULL CHECK (batch_number > 0),
  request_body TEXT NOT NULL,
  PRIMARY KEY (session_id, batch_number)
);

-- The private stage and accepted journal use one fixture D1 database. The legacy selected copies
-- live in NOTES and are fenced between sealing this intent and atomically publishing the snapshot.
CREATE TABLE migration_fixture_activation (
  journal TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  through_batch INTEGER NOT NULL,
  through_event INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  cursor TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1))
);

CREATE TABLE staged_text_versions (
  session_id TEXT PRIMARY KEY NOT NULL,
  generation INTEGER NOT NULL
);

CREATE TRIGGER staged_text_insert_version AFTER INSERT ON staged_text_batches BEGIN
  INSERT INTO staged_text_versions VALUES (new.session_id, 1)
  ON CONFLICT (session_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER staged_text_keep_identity BEFORE UPDATE OF session_id, batch_number ON staged_text_batches
WHEN old.session_id IS NOT new.session_id OR old.batch_number IS NOT new.batch_number
BEGIN
  SELECT RAISE(ABORT, 'staged batch identity is immutable');
END;

CREATE TRIGGER staged_text_update_version AFTER UPDATE OF request_body ON staged_text_batches BEGIN
  INSERT INTO staged_text_versions VALUES (old.session_id, 1)
  ON CONFLICT (session_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER staged_text_delete_version AFTER DELETE ON staged_text_batches BEGIN
  INSERT INTO staged_text_versions VALUES (old.session_id, 1)
  ON CONFLICT (session_id) DO UPDATE SET generation = generation + 1;
END;

-- After sealing, accepted revisions refer directly to the original batch fragments.
-- Block destructive SQL mutations, including a replace under an existing batch identity.
CREATE TRIGGER staged_text_keep_sealed_insert BEFORE INSERT ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = new.session_id
  AND (active = 0 OR EXISTS (SELECT 1 FROM staged_text_batches
    WHERE session_id = new.session_id AND batch_number = new.batch_number)))
BEGIN
  SELECT RAISE(ABORT, 'sealed migration batch');
END;

CREATE TRIGGER staged_text_keep_sealed_update BEFORE UPDATE ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = old.session_id)
BEGIN
  SELECT RAISE(ABORT, 'sealed migration batch');
END;

CREATE TRIGGER staged_text_keep_sealed_delete BEFORE DELETE ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = old.session_id)
BEGIN
  SELECT RAISE(ABORT, 'sealed migration batch');
END;

CREATE TABLE migration_activation_notes (
  session_id TEXT NOT NULL REFERENCES migration_fixture_activation(session_id),
  note_id TEXT NOT NULL,
  event_number INTEGER NOT NULL,
  first_batch INTEGER NOT NULL,
  last_batch INTEGER NOT NULL,
  text TEXT,
  created_at_ms INTEGER,
  edited_at_ms INTEGER,
  capture_zone TEXT,
  PRIMARY KEY (session_id, note_id)
);

-- Accepted and rejected operations retain the exact staged representation by reference.
-- A long edit history spans as many private batches as it needs without making an oversized D1 row.
ALTER TABLE operations ADD COLUMN migration_first_batch INTEGER;
ALTER TABLE operations ADD COLUMN migration_last_batch INTEGER;
