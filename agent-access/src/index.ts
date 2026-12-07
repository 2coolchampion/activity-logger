import { createAccessWorker, type AccessEnv } from './access-worker';
import { ownerCodePattern } from './owner-auth';
import { releaseStage, releaseStagingPath } from './release-staging';

interface Env extends AccessEnv {
  RELEASE_SYNC_READS?: string;
  RELEASE_SYNC_STAGING?: string;
  RELEASE_SYNC_JOURNAL?: string;
  RELEASE_SYNC?: D1Database;
}

const requiredTables = [
  'operations', 'retired_notes', 'synced_fixture_journals', 'synced_fixture_deleted_notes',
  'synced_query_requests', 'synced_query_items', 'synced_read_grants',
];

const access = createAccessWorker<Env>(async ({ RELEASE_SYNC_READS, RELEASE_SYNC_JOURNAL: journal, RELEASE_SYNC: db }) => {
  if (RELEASE_SYNC_READS !== 'true' || !db || !journal || !/^[A-Za-z0-9_-]{1,128}$/.test(journal)) return;
  try {
    // A migrated database still needs the configured journal's manifest. Its active
    // state is checked again by the approval and read queries.
    const provisioned = await db.prepare(`SELECT 1 AS ready FROM synced_fixture_journals
      WHERE journal = ?1 AND active IN (0, 1)
        AND (SELECT count(*) FROM sqlite_schema
          WHERE type = 'table' AND name IN (SELECT value FROM json_each(?2))) = ?3
        AND (SELECT count(*) FROM pragma_table_info('synced_query_requests')
          WHERE name IN ('grant_id', 'credential_expires_at_ms')) = 2`)
      .bind(journal, JSON.stringify(requiredTables), requiredTables.length).first<{ ready: number }>();
    if (provisioned?.ready === 1) return { db, journal, mode: 'release' };
  } catch {
    // Preserve legacy sharing if the journal binding or its schema is unavailable.
    return;
  }
});

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${releaseStagingPath}/`)) return access.fetch(request, env, ctx);
    const journal = env.RELEASE_SYNC_JOURNAL;
    const code = env.OWNER_ACCESS_CODE;
    if (env.RELEASE_SYNC_STAGING !== 'true' || (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') ||
      url.origin !== env.PUBLIC_ORIGIN ||
      !env.RELEASE_SYNC || !journal || !/^[A-Za-z0-9_-]{1,128}$/.test(journal) || !code || !ownerCodePattern.test(code)) {
      return new Response('Not found.', { status: 404 });
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Origin not allowed.', { status: 403 });
    return releaseStage(request, env.RELEASE_SYNC, env.NOTES, journal, code);
  },
} satisfies ExportedHandler<Env>;
