import { createAccessWorker, type AccessEnv } from './access-worker';

interface Env extends AccessEnv {
  RELEASE_SYNC_READS?: string;
  RELEASE_SYNC_JOURNAL?: string;
  RELEASE_SYNC?: D1Database;
}

const requiredTables = [
  'operations', 'retired_notes', 'synced_fixture_journals', 'synced_fixture_deleted_notes',
  'synced_query_requests', 'synced_query_items', 'synced_read_grants',
];

export default createAccessWorker<Env>(async ({ RELEASE_SYNC_READS, RELEASE_SYNC_JOURNAL: journal, RELEASE_SYNC: db }) => {
  if (RELEASE_SYNC_READS !== 'true' || !db || !journal || !/^[A-Za-z0-9_-]{1,128}$/.test(journal)) return;
  try {
    // Missing migrations or an unavailable binding must leave the selected-copy service usable.
    const tables = await db.prepare(`SELECT count(*) AS present FROM sqlite_schema
      WHERE type = 'table' AND name IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(requiredTables)).first<{ present: number }>();
    if (tables?.present === requiredTables.length) return { db, journal, mode: 'release' };
  } catch {
    return;
  }
});
