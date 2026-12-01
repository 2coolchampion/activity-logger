CREATE TABLE shared_notes (
    id TEXT PRIMARY KEY NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    capture_zone TEXT NOT NULL,
    edited_at_ms INTEGER CHECK (edited_at_ms >= 0),
    legacy_saved_at_ms INTEGER CHECK (legacy_saved_at_ms >= 0),
    body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 524288),
    CHECK (edited_at_ms IS NULL OR legacy_saved_at_ms IS NULL)
);

CREATE INDEX shared_notes_created ON shared_notes (created_at_ms DESC, id DESC);
CREATE INDEX shared_notes_edited ON shared_notes (edited_at_ms DESC, id DESC);
