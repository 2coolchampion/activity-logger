export const legacyCopiesOpen = 'EXISTS (SELECT 1 FROM synced_fixture_legacy_state WHERE id = 1 AND suspended = 0)';

export const legacySharingSuspendedMessage = 'Legacy selected-copy sharing is suspended.';

export function legacyState(db: D1Database) {
  return db.prepare(`SELECT NOT ${legacyCopiesOpen} AS suspended`);
}

export async function readLegacyCopies<Row>(db: D1Database, statement: D1PreparedStatement, fixture: boolean) {
  if (!fixture) return (await statement.all<Row>()).results;
  // Read visibility and content from one NOTES transaction. Cutover never
  // depends on a stale flag sampled before entering this database.
  const [state, records] = await db.batch<Row | { suspended: number }>([legacyState(db), statement]);
  return (state.results[0] as { suspended: number }).suspended ? null : records.results as Row[];
}
