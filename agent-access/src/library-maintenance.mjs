// Offline operator entry point. Never mount this on a Worker route.
import { AwsClient } from 'aws4fetch';
import { cleanExpiredPublications, withPgClient } from '@activity-logger/core/postgres';
import { original } from './library-media.ts';

async function main() {
  const { DATABASE_URL, R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  const apply = process.argv[2] === '--apply';
  if (!DATABASE_URL || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY ||
      !/^[a-f0-9]{32}$/.test(R2_ACCOUNT_ID ?? '') || !/^[a-z0-9-]+$/.test(R2_BUCKET_NAME ?? '') ||
      process.argv.length !== (apply ? 3 : 2)) throw Error('Invalid configuration');
  const client = new AwsClient({
    service: 's3', region: 'auto', accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY,
    retries: 0,
  });
  const base = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET_NAME}/`;
  async function request(method, key) {
    const response = await client.fetch(base + key, { method, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (method === 'HEAD' && response.status === 404) return null;
    if (!response.ok) throw Error('Storage unavailable');
    return response;
  }
  const bucket = {
    disabled: async () => !!await request('HEAD', 'control/disabled'),
    async publisher(tenant, digest) {
      const head = await request('HEAD', original(tenant, digest));
      return head?.headers.get('x-amz-meta-publisher') ?? null;
    },
    async remove(tenant, digest) {
      await request('DELETE', original(tenant, digest));
    },
  };
  const result = await withPgClient(DATABASE_URL, db => cleanExpiredPublications(db, bucket, apply));
  console.log({ apply, ...result });
}

main().catch(() => {
  console.error('Maintenance stopped. Verify shutdown, database, locks and bucket access before retrying.');
  process.exitCode = 1;
});
