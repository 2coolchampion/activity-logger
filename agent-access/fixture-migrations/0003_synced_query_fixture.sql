-- Accepted synthetic revisions carry only recorded times. Pre-existing rows retain nulls.
ALTER TABLE operations ADD COLUMN created_at_ms INTEGER;
ALTER TABLE operations ADD COLUMN edited_at_ms INTEGER;
ALTER TABLE operations ADD COLUMN capture_zone TEXT;
ALTER TABLE operations ADD COLUMN fixture_occurred_at_ms INTEGER;

-- This manifest simulates a verified and activated journal in the disposable query fixture.
CREATE TABLE synced_fixture_journals (
  journal TEXT PRIMARY KEY,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);

-- A fixture can withdraw a saved note without reading or changing the Android journal.
CREATE TABLE synced_fixture_deleted_notes (
  journal TEXT NOT NULL,
  note_id TEXT NOT NULL,
  PRIMARY KEY (journal, note_id)
);

CREATE TABLE synced_query_requests (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  connection TEXT NOT NULL,
  connection_label TEXT NOT NULL,
  journal TEXT NOT NULL,
  dataset TEXT NOT NULL,
  time_field TEXT NOT NULL CHECK (time_field IN ('created_at', 'edited_at')),
  from_at_ms INTEGER NOT NULL,
  to_at_ms INTEGER NOT NULL CHECK (from_at_ms < to_at_ms),
  time_zone TEXT NOT NULL,
  from_display TEXT NOT NULL,
  to_display TEXT NOT NULL,
  whole_days INTEGER NOT NULL CHECK (whole_days IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'denied', 'approved', 'executed')),
  expires_at_ms INTEGER NOT NULL,
  materialization_id TEXT
);

CREATE INDEX synced_query_expiry ON synced_query_requests (expires_at_ms);

CREATE TABLE synced_query_items (
  request_id TEXT NOT NULL REFERENCES synced_query_requests (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  sequence INTEGER NOT NULL REFERENCES operations (sequence),
  ref TEXT NOT NULL,
  cursor TEXT NOT NULL,
  date_at_ms INTEGER NOT NULL,
  PRIMARY KEY (request_id, position),
  UNIQUE (request_id, ref),
  UNIQUE (request_id, cursor)
);
