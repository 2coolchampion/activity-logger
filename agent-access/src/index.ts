import { notifyTenantSync } from './v2-sync-http';
import { handleStep0Request, type Step0Env } from './step0-routes';
import { createAccessWorker, type AccessEnv } from './access-worker';
import { ownerCodePattern } from './owner-auth';
import { androidStage, androidJournal } from './android-journal-adapter';
import { releaseStagingPath } from './release-staging';

export { Step0TextStreamDurableObject } from './step0-text-stream-do';

// The local config uses this entry point without the release-only bindings.
type Env = AccessEnv & Step0Env & Partial<Omit<DeployEnv, keyof AccessEnv>>;

// Keep this list aligned with synced queries and accepted journal reads and writes.
const requiredSchema = JSON.stringify({
  operations: [
    'sequence', 'journal', 'operation_id', 'client', 'note_id', 'base_revision', 'incoming_text', 'accepted',
    'result_revision', 'result_text', 'cursor', 'operation_kind', 'deleted_revision', 'request_note_id',
    'created_at_ms', 'edited_at_ms', 'capture_zone', 'fixture_occurred_at_ms',
    'migration_first_batch', 'migration_last_batch', 'accepted_at_ms',
    'created_by_connection', 'created_by_client', 'created_by_label', 'source_created_at_ms',
  ],
  fixture_feed: ['journal', 'sequence', 'cursor', 'note_id', 'revision', 'text'],
  fixture_feed_floor: ['journal', 'sequence', 'cursor'],
  retired_notes: ['journal', 'note_id', 'revision'],
  staged_text_batches: ['session_id', 'batch_number', 'request_body'],
  synced_fixture_journals: ['journal', 'active'],
  synced_fixture_deleted_notes: ['journal', 'note_id'],
  synced_query_requests: [
    'id', 'owner', 'connection', 'connection_label', 'journal', 'dataset', 'time_field', 'from_at_ms', 'to_at_ms',
    'time_zone', 'from_display', 'to_display', 'whole_days', 'status', 'expires_at_ms', 'materialization_id',
    'grant_id', 'credential_expires_at_ms',
  ],
  synced_query_items: ['request_id', 'position', 'sequence', 'ref', 'cursor', 'date_at_ms'],
  synced_read_grants: ['id', 'owner', 'connection', 'journal', 'dataset', 'label', 'approved_at_ms', 'expires_at_ms', 'revoked_at_ms'],
});

const access = createAccessWorker<Env>(async (env) => {
  const { GRAPH_DB, RELEASE_SYNC_READS, RELEASE_SYNC_JOURNAL: journal, RELEASE_SYNC: db } = env;
  if (RELEASE_SYNC_READS !== 'true' || !db || !journal || !/^[A-Za-z0-9_-]{1,128}$/.test(journal)) return;
  try {
    // A migrated database still needs the configured journal's manifest. Its active
    // state is checked again by the approval and read queries.
    const provisioned = await db.prepare(`SELECT 1 AS ready FROM synced_fixture_journals
      WHERE journal = ?1 AND active IN (0, 1)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?2) AS required
          WHERE NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = required.key)
            OR (SELECT count(*) FROM pragma_table_info(required.key)
                WHERE name IN (SELECT value FROM json_each(required.value))) <> json_array_length(required.value)
        )`)
      .bind(journal, requiredSchema).first<{ ready: number }>();
    if (provisioned?.ready === 1) return { ...await androidJournal(db, journal, GRAPH_DB,
      (tenant, seq) => notifyTenantSync(env, tenant, seq)), mode: 'release' };
  } catch {
    // Leave synced access unavailable if the journal binding or schema cannot be verified.
    return;
  }
});

export default {
  fetch(request, env, ctx) {
    const step0 = handleStep0Request(request, env);
    if (step0) return step0;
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
    return androidStage(request, env.RELEASE_SYNC, journal, code, env.GRAPH_DB,
      (tenant, seq) => notifyTenantSync(env, tenant, seq, ctx));
  },
} satisfies ExportedHandler<Env>;
export { TenantSyncDurableObject } from './tenant-sync-do';
export { TextStreamDurableObject } from './text-stream-do';
export { UiPresenceDurableObject } from './ui-presence-do';
