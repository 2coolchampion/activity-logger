-- Record verified creation provenance on accepted operations without altering prior rows.
ALTER TABLE operations ADD COLUMN created_by_connection TEXT;
ALTER TABLE operations ADD COLUMN created_by_client TEXT;
ALTER TABLE operations ADD COLUMN created_by_label TEXT;
ALTER TABLE operations ADD COLUMN accepted_at_ms INTEGER;
ALTER TABLE operations ADD COLUMN source_created_at_ms INTEGER;
