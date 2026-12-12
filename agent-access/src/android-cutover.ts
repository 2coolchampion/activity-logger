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
  await androidTransaction(db, key, async () => {
    if (from === 'd1')
      await db.query(
        'INSERT INTO android_journal_authority(tenant_id,journal) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [tenantId, journal],
      );
    const result = await db.query(
      `UPDATE android_journal_authority SET authority='fenced',fenced_from=$3,fenced_at=now()
      WHERE tenant_id=$1 AND journal=$2 AND coalesce(fenced_from,authority)=$3`,
      [tenantId, journal, from],
    );
    if (!result.rowCount) throw Error('Unexpected authority');
  });
  const changed = await d1
    .prepare(
      `INSERT INTO android_route(journal,tenant_id,authority) VALUES(?,?,'fenced')
    ON CONFLICT(journal) DO UPDATE SET authority='fenced' WHERE tenant_id=excluded.tenant_id AND authority IN (?,'fenced')`,
    )
    .bind(journal, tenantId, from)
    .run();
  if (!changed.meta.changes) throw Error('Route mismatch');
}

async function publish(d1: D1Database, key: AndroidKey, target: string) {
  const result = await d1
    .prepare("UPDATE android_route SET authority=? WHERE journal=? AND tenant_id=? AND authority='fenced'")
    .bind(target, key.journal, key.tenantId)
    .run();
  if (!result.meta.changes) throw Error('Route remains fenced');
}

export async function cutoverAndroid(db: Client, d1: D1Database, key: AndroidKey) {
  await fence(db, d1, key, 'd1');
  const source = await readAndroidD1(d1, key.journal);
  const imported = await importAndroidJournal(db, key, source);
  if (!imported.ready) return imported;
  const report = await androidTransaction(db, key, async () => {
    const final = await verifyAndroidImportParity(db, key, await readAndroidD1(d1, key.journal));
    if (final.ready) {
      const changed = await db.query(
        `UPDATE android_journal_authority SET authority='postgres',fenced_from=NULL,
        cutover_at=now(),reconciliation_required=false WHERE tenant_id=$1 AND journal=$2 AND fenced_from='d1'`,
        [key.tenantId, key.journal],
      );
      if (!changed.rowCount) throw Error('Cutover fenced');
    }
    return final;
  });
  if (report.ready) await publish(d1, key, 'postgres');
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
  await fence(db, d1, key, 'postgres');
  await androidTransaction(db, key, async () => {
    const source = await readAndroidPostgres(db, key);
    const policy = await androidVisibility(db, key, source);
    // D1 has no Span policy. Do not release historical plaintext on rollback.
    for (const [id, live] of policy) {
      if (live.protected || (live.hidden && !source.retired.some((r) => r.note_id === id)))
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
      `UPDATE android_journal_authority SET authority='d1',fenced_from=NULL,
      reconciled_at=now(),reconciled_digest=$3,reconciliation_required=false
      WHERE tenant_id=$1 AND journal=$2 AND fenced_from='postgres'`,
      [key.tenantId, key.journal, report.digest],
    );
    if (!changed.rowCount) throw Error('Rollback fenced');
  });
  await publish(d1, key, 'd1');
}

// Recover a lost publication response, or explicitly abort a failed fence.
// The caller cannot choose a target. It is always the last committed writer.
export async function resumeAndroidAuthority(db: Client, d1: D1Database, key: AndroidKey) {
  await androidTransaction(db, key, async () => {
    const {
      rows: [state],
    } = await db.query(
      `SELECT coalesce(fenced_from,authority) AS writer FROM android_journal_authority
      WHERE tenant_id=$1 AND journal=$2 FOR UPDATE`,
      [key.tenantId, key.journal],
    );
    if (!state) throw Error('Missing authority');
    const route = await d1
      .prepare('SELECT authority FROM android_route WHERE tenant_id=? AND journal=?')
      .bind(key.tenantId, key.journal)
      .first<{ authority: string }>();
    if (route?.authority === 'fenced') await publish(d1, key, state.writer);
    else if (route?.authority !== state.writer) throw Error('Route mismatch');
    await db.query(
      `UPDATE android_journal_authority SET authority=$3,fenced_from=NULL
      WHERE tenant_id=$1 AND journal=$2`,
      [key.tenantId, key.journal, state.writer],
    );
  });
}
