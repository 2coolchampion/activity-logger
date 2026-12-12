import { verifyAndroidBackup, type AndroidDriveCopy } from './android-backup.ts';
import { requireAndroidSize } from './android-size.ts';
import { patchAndroidSnapshot, SnapshotConflict } from './android-diff.ts';
import type { Client } from 'pg';
import { LoroDoc } from 'loro-crdt';
import { loroEngine } from '@activity-logger/text-stream';
import { ActionConflictError, canonicalJson, sha256Hex, type ActionAuthContext } from '../index.ts';
import { PostgresActionStore } from './index.ts';
import { lockSequence, SyncWriter } from './sync-write.ts';
import { projections, ready } from './text-streams.ts';
import {
  androidSchemasIntact,
  legacyMetadata,
  saveAndroidMetadata,
  saveFeed,
  saveReceipt,
} from './android-graph.ts';
import {
  androidDigest,
  androidFeedRow,
  androidHeads,
  androidMigration,
  type AndroidExport,
  type AndroidKey,
  type AndroidOperation,
} from './android-source.ts';

export * from './android-source.ts';
export * from './android-backup.ts';
export { requireAndroidSize };

function actor(tenantId: string, op?: AndroidOperation): ActionAuthContext {
  return {
    tenantId,
    actorId: 'android-bridge',
    ownerHash: '',
    credentialEpoch: 0,
    transport: op?.created_by_connection ? 'mcp' : 'http',
    connection: {
      id: op?.created_by_connection ?? 'android',
      clientName: op?.created_by_client ?? 'Android',
      ownerLabel: op?.created_by_label ?? null,
      label: op?.created_by_label ?? 'Android',
    },
    scopes: ['graph:read', 'graph:write'],
    excludedEntityIds: [],
    expiresAtMs: null,
    revokedAtMs: null,
  };
}

export async function androidTransaction<T>(db: Client, key: AndroidKey, run: () => Promise<T>) {
  return new PostgresActionStore(db).transaction(async () => {
    await lockSequence(db, key.tenantId);
    return run();
  });
}

// Remote plain-text edits clear formatting but retain the last accepted phone history.
function previousHistory(source: AndroidExport, op: AndroidOperation) {
  if (op.migration_first_batch !== null) return [];
  const prior = source.operations.findLast(
    (o) =>
      o.accepted && o.note_id === op.note_id && o.sequence < op.sequence && o.migration_first_batch !== null,
  );
  return prior ? androidMigration(prior, source.batches).history : [];
}

async function projectAndroidNote(db: Client, key: AndroidKey, source: AndroidExport, op: AndroidOperation) {
  const { tenantId, journal } = key;
  const store = new PostgresActionStore(db);
  const auth = actor(tenantId, op);
  const {
    rows: [prior],
  } = await db.query(
    `SELECT n.*,s.snapshot_bytes,p.intact,p.projection_status,p.accepted_revision,
    p.projected_revision,e.is_secret OR e.deleted_at IS NOT NULL OR EXISTS(
      SELECT 1 FROM entity_text_spans m JOIN entities c ON c.tenant_id=m.tenant_id AND c.entity_id=m.span_entity_id
      WHERE m.tenant_id=n.tenant_id AND m.entity_id=n.entity_id
        AND (m.is_secret OR m.label='#secret' OR c.is_secret OR c.deleted_at IS NOT NULL)) AS protected
    FROM android_notes n JOIN entities e USING(tenant_id,entity_id) LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
    LEFT JOIN text_projection_state p USING(tenant_id,entity_id) WHERE tenant_id=$1 AND journal=$2 AND note_id=$3`,
    [tenantId, journal, op.note_id],
  );
  if (prior && Number(prior.synced_revision) === op.result_revision) return;
  if (prior?.protected) throw new ActionConflictError('Protected journal note.');
  if (
    prior?.retired_at ||
    !op.accepted ||
    !op.result_revision ||
    op.result_text === null ||
    op.journal !== journal
  )
    throw Error('Invalid journal transition');
  requireAndroidSize(op.result_text);
  const operation_id =
    'android:' + (await sha256Hex(canonicalJson([journal, op.note_id, op.operation_id, op.result_revision])));
  const entity_id: string = prior?.entity_id ?? (await store.insertEntity(tenantId, {})).entity_id;
  const writer = new SyncWriter(db);
  if (!prior)
    await writer.append(auth, operation_id, { actionName: 'entity_create', response: { entity_id } }, true);
  let bytes: Uint8Array;
  if (!prior) {
    // A deterministic peer is used only for the immutable seed, never for concurrent editing.
    const seed = new LoroDoc();
    try {
      seed.setPeerId(BigInt('0x' + operation_id.slice(8, 23)));
      seed.getText('content').insert(0, op.result_text);
      bytes = seed.export({ mode: 'snapshot' });
    } finally {
      seed.free();
    }
  } else {
    ready(prior);
    const doc = loroEngine.create(new Uint8Array(prior.snapshot_bytes));
    try {
      const version = doc.version();
      patchAndroidSnapshot(doc, op.result_text);
      bytes = doc.exportUpdate(version);
    } finally {
      doc.dispose();
    }
  }
  // This local coordinator flushes in the same transaction as the receipt.
  // Only trusted server-generated deltas enter the binary update path.
  store.text.journalInbound = true;
  await store.text.edit(
    { ...auth, scopes: [...auth.scopes, 'graph:read-secret'] },
    { entity_id, operation_id, bytes },
  );
  await saveAndroidMetadata(db, auth, entity_id, op, source.batches, previousHistory(source, op));
  if (op.operation_kind === 'delete') await withdraw(db, auth, entity_id, operation_id);
}

async function withdraw(db: Client, auth: ActionAuthContext, entity_id: string, operation_id: string) {
  const writer = new SyncWriter(db);
  const tenantId = auth.tenantId;
  await writer.prepare({ ...auth, scopes: [...auth.scopes, 'graph:read-secret'] }, { entity_id }, false, true);
  const { revision } = await writer.remove(tenantId, 'entity_delete', { entity_id });
  await writer.append(auth, operation_id, {
    actionName: 'entity_delete',
    response: { entity_id, status: 'deleted', revision },
  });
}

export async function readAndroidPostgres(db: Client, key: AndroidKey): Promise<AndroidExport> {
  const args = [key.tenantId, key.journal];
  const {
    rows: [row],
  } = await db.query('SELECT * FROM android_journal_authority WHERE tenant_id=$1 AND journal=$2', args);
  if (!row) throw Error('Missing authority');
  const receipts = await db.query(
    `SELECT * FROM android_batch_receipts WHERE tenant_id=$1 AND journal=$2 ORDER BY sequence`,
    args,
  );
  const operations: AndroidOperation[] = [],
    batches: AndroidExport['batches'] = [];
  for (const r of receipts.rows) {
    const op = r.kind === 'operation';
    if (
      Number(r.sequence) !== (op ? r.payload.sequence : r.payload.batch_number) ||
      r.receipt_id !== (op ? r.payload.operation_id : r.payload.session_id + ':' + r.payload.batch_number) ||
      r.cursor !== (r.payload.cursor ?? null)
    )
      throw Error('Receipt integrity');
    if (op) operations.push(r.payload);
    else batches.push(r.payload);
  }
  const retired = (
    await db.query(
      `SELECT journal,note_id,deleted_revision::float8 AS revision FROM android_notes
    WHERE tenant_id=$1 AND journal=$2 AND retired_at IS NOT NULL ORDER BY note_id COLLATE "C"`,
      args,
    )
  ).rows;
  const feed = (
    await db.query(
      `SELECT payload FROM android_change_feed WHERE tenant_id=$1 AND journal=$2
    AND sequence>$3 ORDER BY sequence`,
      [...args, row.floor_sequence ?? 0],
    )
  ).rows.map((r) => r.payload);
  return {
    journal: key.journal,
    active: row.active,
    control: row.control,
    operations,
    batches,
    feed,
    retired,
    floor: row.floor_cursor
      ? { journal: key.journal, cursor: row.floor_cursor, sequence: Number(row.floor_sequence) }
      : null,
  };
}

export async function androidVisibility(
  db: Client,
  key: AndroidKey,
  source: AndroidExport,
  mode: 'read' | 'policy' = 'read',
) {
  const { rows } = await db.query(
    `SELECT n.note_id,n.entity_id,p.*,s.plain_text,e.is_secret,e.deleted_at,
    EXISTS(SELECT 1 FROM entity_text_spans m JOIN entities child ON child.tenant_id=m.tenant_id AND child.entity_id=m.span_entity_id
      WHERE m.tenant_id=n.tenant_id AND m.entity_id=n.entity_id AND
      (m.is_secret OR m.label='#secret' OR child.is_secret OR child.deleted_at IS NOT NULL)) AS protected
    FROM android_notes n JOIN entities e USING(tenant_id,entity_id)
    LEFT JOIN text_projection_state p USING(tenant_id,entity_id) LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
    WHERE n.tenant_id=$1 AND n.journal=$2`,
    [key.tenantId, key.journal],
  );
  const heads = androidHeads(source);
  if (rows.length !== heads.size) throw Error('Missing projection');
  const visibility = new Map<
    string,
    { hidden: boolean; protected: boolean; text: string; publicHistory: boolean }
  >();
  for (const row of rows) {
    ready(row);
    const head = heads.get(row.note_id);
    if (!head || row.plain_text !== head.result_text) throw Error('Stale projection');
    const withdrawn = source.control.withdrawn.some(
      (d) => d.note_id.toLowerCase() === row.note_id.toLowerCase(),
    );
    const hidden = row.is_secret || !!row.deleted_at || withdrawn;
    // D1 delta pages retain public revisions preceding a tombstone. Frozen
    // approval reads and current snapshots still exclude the retired note.
    const publicHistory = head.operation_kind === 'delete' && !withdrawn && !row.is_secret && !row.protected;
    const text =
      hidden || mode === 'policy'
        ? ''
        : row.protected
          ? (await projections(db, actor(key.tenantId), [row.entity_id]))[0]?.plain_text
          : row.plain_text;
    if (text === undefined) throw Error('Missing projection');
    visibility.set(row.note_id, { hidden, protected: row.protected, text, publicHistory });
  }
  return visibility;
}

export async function saveAndroidControl(db: Client, key: AndroidKey, source: AndroidExport) {
  if (!source.active) {
    // Return-to-local retains receipts for reconciliation but withdraws all
    // live graph records and sends tombstones to clients with cached copies.
    const live = await db.query(
      `SELECT n.entity_id FROM android_notes n JOIN entities e USING(tenant_id,entity_id)
      WHERE n.tenant_id=$1 AND journal=$2 AND e.deleted_at IS NULL`,
      [key.tenantId, key.journal],
    );
    for (const row of live.rows)
      await withdraw(db, actor(key.tenantId), row.entity_id, 'android:withdraw:' + row.entity_id);
  }
  // D1 exports use binary key order. Keep generated approvals in that same order.
  const byId = (a: { id: string }, b: { id: string }) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
  source.control.requests.sort(byId);
  source.control.grants.sort(byId);
  source.control.items.sort((a, b) =>
    a.request_id === b.request_id ? a.position - b.position : a.request_id < b.request_id ? -1 : 1,
  );
  await db.query(
    `UPDATE android_journal_authority SET control=$3,active=$4,floor_sequence=$5,floor_cursor=$6,
    reconciliation_required=reconciliation_required OR authority='postgres'
    WHERE tenant_id=$1 AND journal=$2`,
    [key.tenantId, key.journal, source.control, source.active, source.floor?.sequence, source.floor?.cursor],
  );
}

export async function appendAndroidOperation(
  db: Client,
  key: AndroidKey,
  source: AndroidExport,
  op: AndroidOperation,
) {
  if (op.accepted) {
    try {
      await projectAndroidNote(db, key, source, op);
      await saveFeed(db, key.tenantId, op);
    } catch (error) {
      // Alignment is checked before the coordinator reserves a revision.
      // Retain the failed operation so Android and MCP retries agree.
      if (!(error instanceof SnapshotConflict)) throw error;
      const head = androidHeads(source).get(op.note_id);
      if (!head) throw error;
      op.accepted = 0;
      op.cursor = null;
      op.result_revision = head.result_revision;
      op.result_text = op.operation_kind === 'edit' ? head.result_text : null;
      if (op.operation_kind === 'edit') op.edited_at_ms = null;
      else op.accepted_at_ms = null;
    }
  }
  await saveReceipt(db, key, op);
}
export { saveReceipt as saveAndroidReceipt };

function validateSource(source: AndroidExport) {
  if (
    !source.active &&
    (source.operations.length || source.batches.length || source.feed.length || source.retired.length)
  )
    throw Error('Inactive export');
  const { activation, installation, grants, requests, withdrawn } = source.control;
  if (
    [...activation, ...installation, ...grants, ...requests, ...withdrawn].some(
      (row) => row.journal !== source.journal,
    ) ||
    (source.floor && source.floor.journal !== source.journal)
  )
    throw Error('Journal mismatch');
  const session = activation[0];
  if (source.active && ((session && !session.active) || source.control.finishes.length))
    throw Error('Invalid activation');
  if (source.batches.some((b, i) => b.session_id !== session?.session_id || b.batch_number !== i + 1))
    throw Error('Invalid session');
  const accepted = source.operations.filter((o) => o.accepted);
  const expected = accepted.filter((o) => o.sequence > (source.floor?.sequence ?? 0)).map(androidFeedRow);
  if (canonicalJson(expected) !== canonicalJson(source.feed)) throw Error('Invalid feed');
  const deleted = accepted
    .filter((o) => o.operation_kind === 'delete')
    .map((o) => ({ journal: o.journal, note_id: o.note_id, revision: o.result_revision }))
    .sort((a, b) => (a.note_id < b.note_id ? -1 : 1));
  if (canonicalJson(deleted) !== canonicalJson(source.retired)) throw Error('Invalid retirement');
  return [...androidHeads(source).values()];
}

export async function verifyAndroidImportParity(db: Client, key: AndroidKey, source: AndroidExport) {
  const mismatches = new Set<string>();
  const compare = (name: string, a: unknown, b: unknown) => {
    if (canonicalJson(a) !== canonicalJson(b)) mismatches.add(name);
  };
  let digest: string | null = null;
  try {
    const heads = validateSource(source);
    if (!source.active) mismatches.add('inactive');
    if (!(await androidSchemasIntact(db, key.tenantId))) mismatches.add('schema');
    const actual = await readAndroidPostgres(db, key);
    for (const field of Object.keys(actual) as (keyof AndroidExport)[])
      compare(field, actual[field], source[field]);
    const { rows } = await db.query(
      `SELECT n.note_id,n.entity_id,n.synced_revision::float8,n.deleted_revision::float8,
      n.created_at_ms::float8,n.edited_at_ms::float8,n.capture_zone,n.unknown_date,n.unknown_edit_date,n.format_json,
      n.edit_history,n.provenance,p.intact,p.projection_status,p.accepted_revision,p.projected_revision,s.plain_text,
      e.deleted_at IS NOT NULL AS retired,e.is_secret AS entity_secret,g.is_secret AS global_secret,
      EXISTS(SELECT 1 FROM entity_text_spans marker JOIN entities child
        ON child.tenant_id=marker.tenant_id AND child.entity_id=marker.span_entity_id
        WHERE marker.tenant_id=n.tenant_id AND marker.entity_id=n.entity_id AND
        (marker.is_secret OR marker.label='#secret' OR child.is_secret OR child.deleted_at IS NOT NULL
         OR NOT EXISTS (SELECT 1 FROM text_stream_commits c WHERE c.tenant_id=n.tenant_id AND c.entity_id=n.entity_id
           AND c.span_id=marker.span_id AND c.span_entity_id=marker.span_entity_id))) AS unexpected_marker,
      g.data_jsonb AS global_data,m.data_jsonb AS meta,m.is_secret,
      g.schema_version AS global_version,m.schema_version AS meta_version
      FROM android_notes n JOIN entities e USING(tenant_id,entity_id)
      LEFT JOIN text_projection_state p USING(tenant_id,entity_id) LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
      LEFT JOIN traits g ON g.tenant_id=n.tenant_id AND g.entity_id=n.entity_id AND g.trait_name='#text-note' AND g.scope_key='global'
      LEFT JOIN traits m ON m.tenant_id=n.tenant_id AND m.entity_id=n.entity_id AND m.trait_name='#android-note-meta' AND m.scope_key='client:android'
      WHERE n.tenant_id=$1 AND n.journal=$2`,
      [key.tenantId, key.journal],
    );
    compare('count', rows.length, heads.length);
    const notes = new Map(rows.map((r) => [r.note_id, r]));
    for (const op of heads) {
      const row = notes.get(op.note_id);
      if (!row) {
        mismatches.add('mapping');
        continue;
      }
      const { global, android } = legacyMetadata(op, source.batches, previousHistory(source, op));
      for (const [field, value] of Object.entries({ ...global, ...android })) compare(field, row[field], value);
      compare('traits', [row.global_data, row.meta, row.is_secret], [global, android, true]);
      compare(
        'visibility',
        [row.entity_secret, row.global_secret, row.unexpected_marker],
        [false, false, false],
      );
      compare('retirement', row.retired, op.operation_kind === 'delete');
      compare('text', row.plain_text, op.result_text);
      requireAndroidSize(row.plain_text);
      if (!row.intact || row.projection_status !== 'ready' || row.projected_revision !== row.accepted_revision)
        mismatches.add('projection');
    }
    const feed = await db.query(
      `SELECT f.* FROM android_change_feed f WHERE tenant_id=$1 AND journal=$2 ORDER BY sequence`,
      [key.tenantId, key.journal],
    );
    const bySequence = new Map(source.operations.map((op) => [op.sequence, op]));
    for (const f of feed.rows) {
      const op = bySequence.get(Number(f.sequence));
      if (!op) {
        mismatches.add('feed');
        continue;
      }
      compare(
        'feed',
        [
          f.cursor,
          f.note_id,
          Number(f.revision),
          f.change_kind,
          f.payload,
          f.connection_id,
          f.client_name,
          f.label,
          f.created_at_ms,
          f.edited_at_ms,
          f.accepted_at_ms,
        ],
        [
          op.cursor,
          op.note_id,
          op.result_revision,
          op.operation_kind,
          androidFeedRow(op),
          op.created_by_connection,
          op.created_by_client,
          op.created_by_label,
          ...[op.created_at_ms, op.edited_at_ms, op.accepted_at_ms].map((n) => (n === null ? null : String(n))),
        ],
      );
    }
    digest = await androidDigest(actual);
  } catch {
    mismatches.add('integrity');
  }
  return { ready: !mismatches.size && source.active, digest, mismatches: [...mismatches] };
}

export interface AndroidImportOptions {
  transitionGeneration?: number;
  chunkSize?: number;
  afterChunk?: (processed: number) => Promise<void>;
  expectedDigest?: string;
  drive?: AndroidDriveCopy;
}
export async function importAndroidJournal(
  db: Client,
  key: AndroidKey,
  source: AndroidExport,
  options: AndroidImportOptions = {},
) {
  const size = options.chunkSize ?? 50;
  const digest = await androidDigest(source);
  const { drive } = options;
  if (
    source.journal !== key.journal ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    (options.expectedDigest !== undefined && digest !== options.expectedDigest) ||
    (drive && !(await verifyAndroidBackup(drive, source)))
  )
    throw Error('Invalid import proof');
  const heads = validateSource(source);
  const args = [key.tenantId, key.journal];
  const receipts = [...source.operations, ...source.batches];
  const total = heads.length + receipts.length;
  let processed = 0;
  do {
    const progress = await androidTransaction(db, key, async () => {
      await db.query(
        'INSERT INTO android_journal_authority(tenant_id,journal) VALUES($1,$2) ON CONFLICT DO NOTHING',
        args,
      );
      const {
        rows: [state],
      } = await db.query(
        `SELECT * FROM android_journal_authority a LEFT JOIN android_import_checkpoints c
        USING(tenant_id,journal) WHERE tenant_id=$1 AND journal=$2 FOR UPDATE OF a`,
        args,
      );
      if (
        state.publication_pending ||
        (state.fenced_from ?? state.authority) !== 'd1' ||
        (state.authority === 'fenced' ? Number(state.transition_generation) : undefined) !==
          options.transitionGeneration
      )
        throw Error('Import fenced');
      if (source.active && !processed && !(await androidSchemasIntact(db, key.tenantId, actor(key.tenantId))))
        return null;
      if (state.phase === 'complete' && state.source_digest === digest) return total;
      const from = state.source_digest === digest ? Number(state.processed) : 0;
      const until = Math.min(total, from + size);
      for (const op of heads.slice(from, until)) await projectAndroidNote(db, key, source, op);
      const done = until === total;
      const after = source.floor?.sequence ?? 0;
      const chunk = receipts.slice(Math.max(0, from - heads.length), Math.max(0, until - heads.length));
      for (const row of chunk) {
        await saveReceipt(db, key, row, true);
        if ('accepted' in row && row.accepted && row.sequence > after)
          await saveFeed(db, key.tenantId, row, true);
      }
      if (done) await saveAndroidControl(db, key, source);
      await db.query(
        `INSERT INTO android_import_checkpoints(tenant_id,journal,source_digest,phase,processed,cursor)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,journal) DO UPDATE SET source_digest=$3,phase=$4,
        processed=$5,cursor=$6,last_verified_digest=NULL,updated_at=now()`,
        [
          ...args,
          digest,
          done ? 'verify' : until >= heads.length ? 'receipts' : 'notes',
          until,
          done
            ? (source.feed.at(-1)?.cursor ?? source.floor?.cursor)
            : (heads[until - 1]?.cursor ??
              chunk.findLast((r): r is AndroidOperation => 'cursor' in r && r.cursor !== null)?.cursor ??
              state.cursor),
        ],
      );
      return until;
    });
    if (progress === null) return { ready: false, digest: null, mismatches: ['schema'] };
    processed = progress;
    await options.afterChunk?.(processed);
  } while (processed < total);
  return androidTransaction(db, key, async () => {
    const report = await verifyAndroidImportParity(db, key, source);
    if (report.ready)
      await db.query(
        `UPDATE android_import_checkpoints SET phase='complete',last_verified_digest=$3,
      updated_at=now() WHERE tenant_id=$1 AND journal=$2 AND source_digest=$3`,
        [...args, digest],
      );
    return report;
  });
}
