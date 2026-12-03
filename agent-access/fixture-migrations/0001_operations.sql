-- One immutable row records the request, terminal result, and accepted feed entry.
-- Only accepted rows can be read as current notes or used as feed checkpoints.
CREATE TABLE operations (
  sequence INTEGER PRIMARY KEY,
  journal TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  client TEXT NOT NULL,
  note_id TEXT NOT NULL,
  base_revision INTEGER,
  incoming_text TEXT NOT NULL,
  accepted INTEGER NOT NULL CHECK (accepted IN (0, 1)),
  result_revision INTEGER,
  result_text TEXT,
  cursor TEXT,
  UNIQUE (journal, operation_id),
  UNIQUE (journal, cursor),
  CHECK (accepted = 0 OR (result_revision IS NOT NULL AND result_text IS NOT NULL AND cursor IS NOT NULL))
);

CREATE UNIQUE INDEX accepted_note_revision ON operations (journal, note_id, result_revision DESC)
  WHERE accepted = 1;
CREATE INDEX accepted_feed ON operations (journal, sequence) WHERE accepted = 1;
