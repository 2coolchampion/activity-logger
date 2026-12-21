import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCoreMigrations } from '@activity-logger/core/migrations';
import { Client } from 'pg';
import { createRehearsal } from './release-rehearsal-worker.mjs';

// Hyperdrive reconstructs the connection URL. A disposable login keeps search_path
// scoped to this test even when URL options are stripped.
export async function startGraph(t, { tenantSync = false, textStreams = false, library = false, vars = {} } = {}) {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres');
  const db = new Client({ connectionString: url.href });
  await db.connect();
  const schema = 'actions_' + randomBytes(12).toString('hex');
  const dir = await mkdtemp(join(tmpdir(), 'graph-'));
  let worker;
  t.after(async () => {
    try {
      // Hooks run FIFO, so stop alarms before dropping the schema they query.
      await worker?.stop();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.query(`DROP ROLE IF EXISTS ${schema}`);
    } finally {
      await db.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
  await runCoreMigrations(db, { schema });
  url.username = schema;
  url.password = randomBytes(24).toString('hex');
  await db.query(`CREATE ROLE ${schema} LOGIN PASSWORD '${url.password}'`);
  await db.query(`ALTER ROLE ${schema} SET search_path TO ${schema}`);
  await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${schema}`);
  await db.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${schema} TO ${schema}`);
  await db.query(`SET search_path TO ${schema}`);
  const config = JSON.parse(await readFile('wrangler.release-rehearsal.jsonc', 'utf8'));
  if (tenantSync || textStreams || library) {
    const local = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
    config.durable_objects = local.durable_objects;
    config.migrations = local.migrations;
    await db.query(`GRANT DELETE ON traits, edges, entity_text_streams TO ${schema}`);
  }
  config.main = resolve(textStreams ? 'test/text-crash-worker.mjs' : config.main);
  if (library) {
    config.main = resolve('test/library-fixture-worker.mjs');
    config.r2_buckets = [{ binding: 'MEDIA', bucket_name: 'private-fixture' }];
    Object.assign(config.vars, {
      LIBRARY_ENABLED: 'true', AI_ENRICHMENT_ENABLED: 'true', R2_ACCOUNT_ID: '1'.repeat(32),
      R2_BUCKET_NAME: 'private-fixture', R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
    });
    await db.query(`GRANT DELETE ON source_vectors, visual_cache TO ${schema}`);
  }
  config.d1_databases[0].migrations_dir = resolve('fixture-migrations');
  config.vars.GRAPH_ACTIONS_ENABLED = 'true';
  config.hyperdrive = [
    { binding: 'GRAPH_DB', id: randomBytes(16).toString('hex'), localConnectionString: url.href },
  ];
  const path = join(dir, 'wrangler.json');
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  worker = await createRehearsal(t, path);
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--file', resolve('fixtures/release-rehearsal.sql'));
  await worker.start(vars);
  return { worker, db };
}
