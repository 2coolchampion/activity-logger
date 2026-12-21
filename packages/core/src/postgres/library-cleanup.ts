import type { Client } from 'pg';

interface MaintenanceBucket {
  disabled(): Promise<boolean>;
  publisher(tenant: string, digest: string): Promise<string | null>;
  remove(tenant: string, digest: string): Promise<void>;
}

// Offline only, with writers drained. Never infer ownership from a digest sent
// by a client. The conditional R2 PUT stamps the winning upload on creation.
// Keep staging receipts intact so an expired operation cannot be reused.
export async function cleanExpiredPublications(db: Client, bucket: MaintenanceBucket, apply = false) {
  async function requireShutdown() {
    if (!(await bucket.disabled())) throw Error('The library must remain disabled');
  }
  await requireShutdown();
  let eligible = 0;
  let removed = 0;
  let cursor: [string, string] | undefined;
  for (;;) {
    await db.query('BEGIN');
    try {
      await db.query(
        'LOCK TABLE media_staging, source_documents, source_originals, source_jobs IN SHARE MODE NOWAIT',
      );
      const batch = await db.query<{ tenant_id: string; sha256: string; uploads: string[] }>(
        `SELECT s.tenant_id, s.sha256, array_agg(s.upload_id) AS uploads
         FROM media_staging s
         WHERE ($1::uuid IS NULL OR (s.tenant_id,s.sha256)>($1,$2::text))
           AND NOT EXISTS (SELECT FROM source_originals o WHERE o.tenant_id=s.tenant_id
             AND o.original->>'sha256'=s.sha256)
           AND NOT EXISTS (SELECT FROM source_documents d WHERE d.tenant_id=s.tenant_id
             AND (d.digest=s.sha256 OR d.candy_asset->>'sha256'=s.sha256))
         GROUP BY s.tenant_id,s.sha256
         HAVING bool_and(s.attached_to IS NULL AND s.expires_at < now()-interval '1 day')
         ORDER BY s.tenant_id,s.sha256 LIMIT 32`,
        cursor ?? [null, null],
      );
      for (const { tenant_id, sha256, uploads } of batch.rows) {
        cursor = [tenant_id, sha256];
        const publisher = await bucket.publisher(tenant_id, sha256);
        if (!publisher || !uploads.includes(publisher)) continue;
        eligible++;
        if (apply) {
          await requireShutdown();
          await bucket.remove(tenant_id, sha256);
          removed++;
        }
      }
      await db.query('COMMIT');
      if (batch.rows.length < 32) return { eligible, removed };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }
}
