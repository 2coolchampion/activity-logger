import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { runCoreMigrations } from '@activity-logger/core/migrations';
import { port, start, stopServers } from './harness';

export async function startGraphServers({ oauth = false, phase2 = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 't4-browser-'));
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres');
  const db = new Client({ connectionString: url.href });
  const schema = 'browser_' + randomBytes(12).toString('hex');
  const code = randomBytes(32).toString('hex');
  await db.connect();
  async function stop() {
    await stopServers();
    try {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await db.query('DROP ROLE IF EXISTS ' + schema);
    } finally {
      await db.end();
      await rm(dir, { recursive: true, force: true });
    }
  }
  try {
    await runCoreMigrations(db, { schema });
    url.username = schema;
    url.password = randomBytes(24).toString('hex');
    await db.query(`CREATE ROLE ${schema} LOGIN PASSWORD '${url.password}'`);
    await db.query(`ALTER ROLE ${schema} SET search_path TO ${schema}`);
    await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${schema}`);
    await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${schema}`);
    const host = '127.0.0.1';
    const workerPort = await port(),
      vitePort = await port();
    const web = 'http://' + host + ':' + vitePort;
    const worker = 'http://' + host + ':' + workerPort;
    const config = JSON.parse(await readFile('../agent-access/wrangler.jsonc', 'utf8'));
    config.main = resolve('../agent-access', config.main);
    config.vars = { PUBLIC_ORIGIN: worker, GRAPH_ACTIONS_ENABLED: 'true', OWNER_ACCESS_CODE: code };
    if (oauth) config.vars.ENABLE_DCR = 'true';
    if (phase2) {
      config.main = resolve('../agent-access/test/phase2-fixture-worker.mjs');
      config.r2_buckets = [{ binding: 'MEDIA', bucket_name: 'private-fixture' }];
      config.vars.PHASE2_ENABLED = 'true';
    }
    config.hyperdrive = [
      { binding: 'GRAPH_DB', id: randomBytes(16).toString('hex'), localConnectionString: url.href },
    ];
    const path = join(dir, 'wrangler.json');
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    start(
      'agent-access',
      'agent-access/node_modules/.bin/wrangler',
      ['dev', '--local', '--config', path, '--ip', host, '--port', workerPort, '--persist-to', dir],
      {},
    );
    start('web', 'node_modules/.bin/vite', ['preview', '--host', host, '--port', vitePort, '--strictPort'], {
      T4_WORKER: worker,
      T4_WEB: web,
    });
    for (let i = 0; i < 150; i++) {
      const response = await fetch(web + '/v2/session', { signal: AbortSignal.timeout(2000) }).catch(
        () => null,
      );
      await response?.body?.cancel();
      if (response?.status === 401) return { web, worker, code, stop };
      await sleep(200);
    }
    throw Error('Graph preview failed to start');
  } catch (error) {
    await stop();
    throw error;
  }
}
