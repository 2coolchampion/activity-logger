-- Keep enrollment rows and stream identities so accepted history and old approvals stay intact.
ALTER TABLE migration_fixture_activation ADD COLUMN original_phone_removed_at_ms INTEGER;
ALTER TABLE replacement_installations ADD COLUMN removed_at_ms INTEGER;
