import type { Client } from 'pg';
import { canonicalJson } from '@activity-logger/core';
import {
  androidTransaction,
  androidVisibility,
  appendAndroidOperation,
  readAndroidPostgres,
  saveAndroidControl,
  saveAndroidReceipt,
  withPgClient,
  type AndroidKey,
} from '@activity-logger/core/postgres';
import { postgresPhone } from './android-phone';
import { androidSyncedStore, type JournalRun } from './android-synced-store';
import { releaseStage } from './release-staging';
import { approvalWindowMs, grantDeadline, type SyncedJournal } from './synced-query-store';

// A request may have resolved D1 before cutover and still be reading its body.
// Put the guard inside *every* legacy transaction, including standalone writes.
// SQLite aborts the entire batch if the route is fenced or has switched.
function guardedD1(db: D1Database, journal: string): D1Database {
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  async function batch<T>(list: D1PreparedStatement[]) {
    const guard = db
      .prepare(
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM android_route WHERE journal=? AND authority<>'d1')
      THEN json('fenced') ELSE 1 END AS allowed`,
      )
      .bind(journal);
    const results = await db.batch<T>([guard, ...list.map((s) => statements.get(s) ?? s)]);
    return results.slice(1);
  }
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const execute = async () => {
      const [result] = await batch([statement]);
      if (!result) throw Error('Missing D1 result');
      return result;
    };
    const proxy = new Proxy(statement, {
      get(_, name) {
        if (name === 'bind') return (...values: unknown[]) => wrap(statement.bind(...values));
        if (name === 'run' || name === 'all') return execute;
        if (name === 'first')
          return async (column?: string) => {
            const row = (await execute()).results[0] as Record<string, unknown> | undefined;
            return row ? (column === undefined ? row : row[column]) : null;
          };
        throw Error('Unsupported journal statement');
      },
    });
    statements.set(proxy, statement);
    return proxy;
  }
  return new Proxy(db, {
    get(_, name) {
      if (name === 'prepare') return (sql: string) => wrap(db.prepare(sql));
      if (name === 'batch') return batch;
      throw Error('Unsupported journal access');
    },
  });
}

type Notify = (tenant: string, seq: number) => Promise<void> | void;
type Connect = <T>(fn: (db: Client) => Promise<T>) => Promise<T>;
function journalRun(connect: Connect, key: AndroidKey, generation: number, notify?: Notify): JournalRun {
  return async (fn) => {
    let seq: number | undefined;
    const result = await connect((db) =>
      androidTransaction(db, key, async () => {
        const {
          rows: [state],
        } = await db.query(
          `SELECT authority FROM android_journal_authority
      WHERE tenant_id=$1 AND journal=$2 AND transition_generation=$3 AND NOT publication_pending FOR UPDATE`,
          [key.tenantId, key.journal, generation],
        );
        if (state?.authority !== 'postgres') throw Error('Journal fenced');
        const source = await readAndroidPostgres(db, key);
        const visibility = await androidVisibility(db, key, source);
        const before = canonicalJson(source.control);
        const active = source.active;
        let changed = false;
        let wrote = false;
        const result = await fn({
          source,
          visibility,
          async append(op) {
            await appendAndroidOperation(db, key, source, op);
            source.operations.push(op);
            changed = !!op.accepted;
            wrote = true;
          },
          async batch(request_body, session_id) {
            const row = { session_id, batch_number: source.batches.length + 1, request_body };
            await saveAndroidReceipt(db, key, row);
            source.batches.push(row);
            wrote = true;
          },
        });
        if (wrote || canonicalJson(source.control) !== before) await saveAndroidControl(db, key, source);
        if (notify && (changed || active !== source.active)) {
          const state = await db.query('SELECT last_seq FROM tenant_sync_state WHERE tenant_id=$1', [
            key.tenantId,
          ]);
          seq = Number(state.rows[0].last_seq);
        }
        return result;
      }),
    );
    if (seq) await notify?.(key.tenantId, seq);
    return result;
  };
}

function readRoute(db: D1Database, journal: string) {
  return db
    .prepare('SELECT tenant_id,authority,transition_generation FROM android_route WHERE journal=?')
    .bind(journal)
    .first<{ tenant_id: string; authority: string; transition_generation: number }>();
}

function unavailable() {
  return Response.json(
    { error: 'journal_unavailable' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function androidJournal(
  db: D1Database,
  journal: string,
  graph?: Hyperdrive,
  notify?: Notify,
): Promise<SyncedJournal & { run?: JournalRun }> {
  const route = await readRoute(db, journal);
  const guarded = guardedD1(db, journal);
  if (!route || route.authority === 'd1') return { db: guarded, journal };
  if (route.authority !== 'postgres' || !graph) throw Error('Journal unavailable');
  const run = journalRun(
    (fn) => withPgClient(graph.connectionString, fn),
    { tenantId: route.tenant_id, journal },
    route.transition_generation,
    notify,
  );
  return { db: guarded, journal, run, postgres: androidSyncedStore(run, approvalWindowMs, grantDeadline) };
}

export async function androidStage(
  request: Request,
  db: D1Database,
  journal: string,
  code: string,
  graph?: Hyperdrive,
  notify?: Notify,
) {
  let adapter: Awaited<ReturnType<typeof androidJournal>>;
  try {
    adapter = await androidJournal(db, journal, graph, notify);
    if (adapter.run) return await postgresPhone(request, adapter.run, code);
  } catch {
    return unavailable();
  }

  try {
    return await releaseStage(request, adapter.db, journal, code);
  } catch (error) {
    // The transaction guard can abort if cutover raced the initial lookup.
    // Otherwise preserve the original D1 failure for the Worker's 500 handler.
    const route = await readRoute(db, journal).catch(() => undefined);
    if (route === undefined || (route && route.authority !== 'd1')) return unavailable();
    throw error;
  }
}
