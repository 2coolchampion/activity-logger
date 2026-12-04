-- A cancelled stage cannot be recreated with its original identity. Rollback retains
-- the activated fragments and records the last committed batch for reconciliation.
CREATE TABLE migration_fixture_finishes (
  session_id TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('cancelled', 'rolled_back')),
  through_batch INTEGER NOT NULL CHECK (through_batch >= 0),
  cursor TEXT,
  CHECK ((state = 'rolled_back') = (cursor IS NOT NULL))
);
