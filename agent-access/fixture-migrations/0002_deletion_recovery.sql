-- Operations are immutable replay records. Feed retention is independent of them.
ALTER TABLE operations ADD COLUMN operation_kind TEXT NOT NULL DEFAULT 'save';
ALTER TABLE operations ADD COLUMN deleted_revision INTEGER;
ALTER TABLE operations ADD COLUMN request_note_id TEXT;
UPDATE operations SET request_note_id = note_id, note_id = lower(note_id) WHERE note_id <> lower(note_id);

CREATE TABLE fixture_feed (
  journal TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  cursor TEXT NOT NULL,
  note_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT,
  PRIMARY KEY (journal, sequence),
  UNIQUE (journal, cursor)
);
INSERT INTO fixture_feed (journal, sequence, cursor, note_id, revision, text)
  SELECT journal, sequence, cursor, note_id, result_revision, result_text
  FROM operations WHERE accepted = 1;

CREATE TABLE fixture_feed_floor (
  journal TEXT PRIMARY KEY NOT NULL,
  sequence INTEGER NOT NULL,
  cursor TEXT NOT NULL
);

CREATE TABLE retired_notes (
  journal TEXT NOT NULL,
  note_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (journal, note_id)
);

CREATE TRIGGER record_accepted_fixture_write AFTER INSERT ON operations
WHEN new.accepted = 1
BEGIN
  INSERT INTO fixture_feed (journal, sequence, cursor, note_id, revision, text)
  VALUES (new.journal, new.sequence, new.cursor, new.note_id, new.result_revision,
    CASE WHEN new.operation_kind = 'delete' THEN NULL ELSE new.result_text END);
  INSERT INTO retired_notes (journal, note_id, revision)
  SELECT new.journal, new.note_id, new.result_revision WHERE new.operation_kind = 'delete';
END;
