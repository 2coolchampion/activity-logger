import { readFile, readdir } from 'node:fs/promises';
import type { Client } from 'pg';

// Use one direct, dedicated Postgres connection. Never migrate via Hyperdrive.
export async function runCoreMigrations(db: Client, { schema }: { schema?: string } = {}) {
  if (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid schema');
  const directory = new URL('../../migrations/', import.meta.url);
  const files = (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort();
  await db.query('BEGIN');
  try {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('core_schema_migrations'))");
    if (schema) {
      await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await db.query(`SET LOCAL search_path TO "${schema}"`);
    }
    await db.query(`CREATE TABLE IF NOT EXISTS core_schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const file of files) {
      if ((await db.query('SELECT 1 FROM core_schema_migrations WHERE filename=$1', [file])).rowCount) continue;
      await db.query(await readFile(new URL(file, directory), 'utf8'));
      await db.query('INSERT INTO core_schema_migrations(filename) VALUES($1)', [file]);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
