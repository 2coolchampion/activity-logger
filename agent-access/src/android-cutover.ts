import type { Client } from 'pg';
import { canonicalJson } from '@activity-logger/core';
import {
  androidDigest,
  androidTransaction,
  androidVisibility,
  importAndroidJournal,
  readAndroidD1,
  readAndroidPostgres,
  verifyAndroidImportParity,
  type AndroidExport,
  type AndroidKey,
} from '@activity-logger/core/postgres';

// Operator-only protocol. Neither an OAuth grant nor an installation credential
// can initiate a change of authority. Retry interrupted transitions in the same direction.
async function fence(db: Client, d1: D1Database, key: AndroidKey, from: 'd1' | 'postgres') {
  const { tenantId, journal } = key;
  const generation = await androidTransaction(db, key, async () => {
    if (from === 'd1')
      await db.query(
        'INSERT INTO android_journal_authority(tenant_id,journal) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [tenantId, journal],
      );
    const result = await db.query(
      `UPDATE android_journal_authority SET authority='fenced',fenced_from=$3,fenced_at=now(),
        transition_generation=transition_generation+CASE WHEN authority='fenced' THEN 0 ELSE 1 END
       WHERE tenant_id=$1 AND journal=$2 AND coalesce(fenced_from,authority)=$3 AND NOT publication_pending
       RETURNING transition_generation`,
      [tenantId, journal, from],
    );
    if (!result.rowCount) throw Error('Unexpected authority or outstanding publication');
    return Number(result.rows[0].transition_generation);
  });
  // The first transition alone may create the route. A retry can only
  // observe its own fence or advance the exact preceding published writer.
  const changed = await d1
    .prepare(
      `INSERT INTO android_route(journal,tenant_id,authority,transition_generation)
      SELECT ?1,?2,'fenced',?3 WHERE ?3=1 OR EXISTS(SELECT 1 FROM android_route WHERE journal=?1)
      ON CONFLICT(journal) DO UPDATE SET authority='fenced',transition_generation=?3
      WHERE tenant_id=?2 AND ((authority=?4 AND transition_generation=?3-1)
        OR (authority='fenced' AND transition_generation=?3))`,
    )
    .bind(journal, tenantId, generation, from)
    .run();
  if (!changed.meta.changes) throw Error('Route mismatch');
  return generation;
}

async function publish(db: Client, d1: D1Database, key: AndroidKey, target: string, generation: number) {
  const result = await d1
    .prepare(
      `UPDATE android_route SET authority=?1 WHERE journal=?2 AND tenant_id=?3
      AND transition_generation=?4 AND authority IN ('fenced',?1)`,
    )
    .bind(target, key.journal, key.tenantId, generation)
    .run();
  if (!result.meta.changes) throw Error('Route generation mismatch');
  await androidTransaction(db, key, async () => {
    const ack = await db.query(
      `UPDATE android_journal_authority SET publication_pending=false
      WHERE tenant_id=$1 AND journal=$2 AND authority=$3 AND transition_generation=$4`,
      [key.tenantId, key.journal, target, generation],
    );
    if (!ack.rowCount) throw Error('Publication superseded');
  });
}

export async function cutoverAndroid(db: Client, d1: D1Database, key: AndroidKey) {
  const generation = await fence(db, d1, key, 'd1');
  const source = await readAndroidD1(d1, key.journal);
  const imported = await importAndroidJournal(db, key, source, { transitionGeneration: generation });
  if (!imported.ready) return imported;
  const report = await androidTransaction(db, key, async () => {
    const final = await verifyAndroidImportParity(db, key, await readAndroidD1(d1, key.journal));
    if (final.ready) {
      const changed = await db.query(
        `UPDATE android_journal_authority SET authority='postgres',fenced_from=NULL,publication_pending=true,
        cutover_at=now(),reconciliation_required=false WHERE tenant_id=$1 AND journal=$2 AND fenced_from='d1' AND transition_generation=$3`,
        [key.tenantId, key.journal, generation],
      );
      if (!changed.rowCount) throw Error('Cutover fenced');
    }
    return final;
  });
  if (report.ready) await publish(db, d1, key, 'postgres', generation);
  return report;
}

function differences(d1: D1Database, prior: AndroidExport, next: AndroidExport) {
  const statements: D1PreparedStatement[] = [];
  const journal = next.journal;
  // Only fixed table names and simple column names from the verified export.
  function insert(table: string, row: object) {
    const names = Object.keys(row);
    if (names.some((n) => !/^\w+$/.test(n))) throw Error('Invalid column');
    statements.push(
      d1
        .prepare(
          'INSERT INTO ' + table + ' (' + names.join(',') + ') VALUES (' + names.map(() => '?').join(',') + ')',
        )
        .bind(...Object.values(row)),
    );
  }
  for (const name of ['operations', 'batches'] as const) {
    if (canonicalJson(prior[name]) !== canonicalJson(next[name].slice(0, prior[name].length)))
      throw Error('Recovery copy diverged');
  }
  for (const batch of next.batches.slice(prior.batches.length)) insert('staged_text_batches', batch);
  for (const op of next.operations.slice(prior.operations.length)) {
    insert('operations', op);
    // The D1 acceptance trigger uses migration time. Restore the original instant.
    if (op.accepted)
      statements.push(
        d1
          .prepare('UPDATE operations SET accepted_at_ms=? WHERE journal=? AND operation_id=?')
          .bind(op.accepted_at_ms, journal, op.operation_id),
      );
  }
  statements.push(
    d1.prepare('DELETE FROM synced_query_requests WHERE journal=?').bind(journal),
    d1.prepare('DELETE FROM synced_read_grants WHERE journal=?').bind(journal),
  );
  for (const grant of next.control.grants) insert('synced_read_grants', grant);
  for (const request of next.control.requests) insert('synced_query_requests', request);
  for (const item of next.control.items) insert('synced_query_items', item);
  return statements;
}

export async function reconcileAndroidRollback(db: Client, d1: D1Database, key: AndroidKey) {
  const generation = await fence(db, d1, key, 'postgres');
  await androidTransaction(db, key, async () => {
    const current = await db.query(
      `SELECT 1 FROM android_journal_authority WHERE tenant_id=$1 AND journal=$2
      AND fenced_from='postgres' AND transition_generation=$3 FOR UPDATE`,
      [key.tenantId, key.journal, generation],
    );
    if (!current.rowCount) throw Error('Rollback superseded');
    const source = await readAndroidPostgres(db, key);
    const policy = await androidVisibility(db, key, source, 'policy');
    // D1 has no Span policy. Do not release historical plaintext on rollback.
    for (const live of policy.values()) {
      if (live.protected || (live.hidden && !live.publicHistory))
        throw Error('Graph protection requires Postgres');
    }
    if (!source.active || !(await verifyAndroidImportParity(db, key, source)).ready)
      throw Error('Unsafe recovery state');
    const prior = await readAndroidD1(d1, key.journal);
    const {
      rows: [checkpoint],
    } = await db.query(
      `SELECT last_verified_digest FROM android_import_checkpoints
      WHERE tenant_id=$1 AND journal=$2`,
      [key.tenantId, key.journal],
    );
    const digest = await androidDigest(prior);
    if (digest !== (await androidDigest(source))) {
      if (checkpoint?.last_verified_digest !== digest) throw Error('Recovery copy diverged');
      await d1.batch(differences(d1, prior, source));
    }
    const restored = await readAndroidD1(d1, key.journal);
    const report = await verifyAndroidImportParity(db, key, restored);
    if (!report.ready || report.digest !== (await androidDigest(source))) throw Error('Reconciliation failed');
    const changed = await db.query(
      `UPDATE android_journal_authority SET authority='d1',fenced_from=NULL,publication_pending=true,
      reconciled_at=now(),reconciled_digest=$3,reconciliation_required=false
      WHERE tenant_id=$1 AND journal=$2 AND fenced_from='postgres' AND transition_generation=$4`,
      [key.tenantId, key.journal, report.digest, generation],
    );
    if (!changed.rowCount) throw Error('Rollback fenced');
  });
  await publish(db, d1, key, 'd1', generation);
}

// Recover a lost publication response, or explicitly abort a failed fence.
// The caller cannot choose a target. It is always the last committed writer.
export async function resumeAndroidAuthority(db: Client, d1: D1Database, key: AndroidKey) {
  const route = await d1
    .prepare('SELECT authority,transition_generation FROM android_route WHERE tenant_id=? AND journal=?')
    .bind(key.tenantId, key.journal)
    .first<{ authority: string; transition_generation: number }>();
  if (!route) throw Error('Missing route');
  const writer = await androidTransaction(db, key, async () => {
    const result = await db.query(
      `UPDATE android_journal_authority SET authority=coalesce(fenced_from,authority),
      fenced_from=NULL,publication_pending=true WHERE tenant_id=$1 AND journal=$2 AND transition_generation=$3
      AND (authority='fenced' OR publication_pending) AND ($4='fenced' OR authority=$4)
      RETURNING authority`,
      [key.tenantId, key.journal, route.transition_generation, route.authority],
    );
    if (!result.rowCount) throw Error('Route generation mismatch or no transition');
    return String(result.rows[0].authority);
  });
  await publish(db, d1, key, writer, route.transition_generation);
}
