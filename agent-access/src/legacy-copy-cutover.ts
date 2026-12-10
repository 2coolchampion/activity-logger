export const legacyCopiesOpen = 'EXISTS (SELECT 1 FROM synced_fixture_legacy_state WHERE id = 1 AND suspended = 0)';

export const legacySharingSuspendedMessage = 'Legacy selected-copy sharing is suspended.';

export function legacyState(db: D1Database) {
  return db.prepare(`SELECT NOT ${legacyCopiesOpen} AS suspended`);
}

export async function closeLegacyCopies(db: D1Database) {
  const [, closed] = await db.batch<{ suspended: number }>([
    db.prepare('UPDATE synced_fixture_legacy_state SET suspended = 1 WHERE id = 1 AND suspended = 0'),
    db.prepare('SELECT suspended FROM synced_fixture_legacy_state WHERE id = 1'),
  ]);
  return closed?.results[0]?.suspended === 1;
}

export async function readLegacyCopies<Row>(db: D1Database, statement: D1PreparedStatement) {
  // Read visibility and content from one NOTES transaction. Cutover never
  // depends on a stale flag sampled before entering this database.
  const [state, records] = await db.batch<Row | { suspended: number }>([legacyState(db), statement]);
  const visibility = state?.results[0] as { suspended: number } | undefined;
  if (!visibility || !records) throw new Error('Legacy copies read batch is incomplete');
  return visibility.suspended ? null : records.results as Row[];
}
