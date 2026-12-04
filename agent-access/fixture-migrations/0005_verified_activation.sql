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

CREATE TRIGGER staged_text_update_version AFTER UPDATE OF request_body ON staged_text_batches BEGIN
  INSERT INTO staged_text_versions VALUES (old.session_id, 1)
  ON CONFLICT (session_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER staged_text_delete_version AFTER DELETE ON staged_text_batches BEGIN
  INSERT INTO staged_text_versions VALUES (old.session_id, 1)
  ON CONFLICT (session_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER staged_text_keep_sealed_update BEFORE UPDATE ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM migration_fixture_activation
  WHERE session_id = old.session_id AND through_batch >= old.batch_number)
BEGIN
  SELECT RAISE(ABORT, 'sealed migration batch');
END;

CREATE TRIGGER staged_text_keep_sealed_delete BEFORE DELETE ON staged_text_batches
WHEN EXISTS (SELECT 1 FROM migration_fixture_activation
  WHERE session_id = old.session_id AND through_batch >= old.batch_number)
BEGIN
  SELECT RAISE(ABORT, 'sealed migration batch');
END;

-- Each accepted revision retains the verified representation, including ordered local history.
ALTER TABLE operations ADD COLUMN migration_payload TEXT;

-- Initial import and later local saves both consume complete events. Group the parts in order
-- without returning assembled notes to the Worker or binding a whole journal as a SQL parameter.
CREATE VIEW migration_fixture_events AS
SELECT session_id, json_extract(request_body, '$.sequence') AS event_number,
  json_extract(request_body, '$.noteId') AS note_id, max(batch_number) AS through_batch,
  group_concat(json_extract(request_body, '$.part'), '' ORDER BY batch_number) AS payload,
  max(json_extract(request_body, '$.final')) AS complete
FROM staged_text_batches GROUP BY session_id, event_number, note_id;
