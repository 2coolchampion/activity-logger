import type { Client } from 'pg';
import { ActionConflictError, canonicalJson, type ActionAuthContext } from '../index.ts';
import {
  androidFeedRow,
  androidMigration,
  type AndroidBatch,
  type AndroidKey,
  type AndroidOperation,
} from './android-source.ts';
import { requireAndroidSize } from './android-size.ts';
import { traitStore } from './traits.ts';
import { schemaStore } from './schemas.ts';
import { SyncWriter } from './sync-write.ts';

export function legacyMetadata(op: AndroidOperation, batches: AndroidBatch[], history: unknown[] = []) {
  const payload = androidMigration(op, batches);
  const global = {
    created_at_ms: op.created_at_ms,
    edited_at_ms: op.edited_at_ms,
    capture_zone: op.capture_zone,
    unknown_date: op.created_at_ms === null,
    unknown_edit_date: op.edited_at_ms === null,
    provenance: {
      connection_id: op.created_by_connection,
      client_name: op.created_by_client,
      label: op.created_by_label,
      client: op.client,
      accepted_at_ms: op.accepted_at_ms,
      source_created_at_ms: op.source_created_at_ms,
    },
  };
  const android = {
    note_id: op.note_id,
    format_json: String(payload?.formatting ?? ''),
    edit_history: payload?.history ?? history,
    synced_revision: op.result_revision,
    deleted_revision: op.operation_kind === 'delete' ? op.result_revision : null,
  };
  return { global, android };
}
const definitions = [
  [
    '#text-note',
    'global',
    ['created_at_ms', 'edited_at_ms', 'capture_zone', 'unknown_date', 'unknown_edit_date', 'provenance'],
  ],
  [
    '#android-note-meta',
    'client:android',
    ['note_id', 'format_json', 'edit_history', 'synced_revision', 'deleted_revision'],
  ],
] as const;

export async function androidSchemasIntact(db: Client, tenant: string, register?: ActionAuthContext) {
  for (const [name, , required] of definitions) {
    const {
      rows: [catalog],
    } = await db.query(
      `SELECT active_version,s.sync_policy,v.schema_jsonb,v.sync_policy AS version_policy
      FROM trait_schemas s JOIN trait_schema_versions v USING(tenant_id,trait_name)
      WHERE tenant_id=$1 AND trait_name=$2 AND active_version=version`,
      [tenant, name],
    );
    if (!catalog && register) {
      const operation_id = 'android:register:' + name;
      await schemaStore(db, true).change(register, {
        trait_name: name,
        schema: { type: 'object', required: [...required] },
        operation_id,
        base_version: 0,
        sync_policy: 'eager',
      });
      await new SyncWriter(db).append(
        register,
        operation_id,
        { actionName: 'schema_apply', response: { trait_name: name } },
        true,
      );
      continue;
    }
    if (
      catalog?.active_version !== 1 ||
      catalog.sync_policy !== 'eager' ||
      catalog.version_policy !== 'eager' ||
      canonicalJson(catalog.schema_jsonb) !== canonicalJson({ type: 'object', required })
    )
      return false;
  }
  return true;
}

export async function saveAndroidMetadata(
  db: Client,
  auth: ActionAuthContext,
  id: string,
  op: AndroidOperation,
  batches: AndroidBatch[],
  history: unknown[] = [],
  archived = false,
) {
  const { tenantId: tenant } = auth;
  const { global, android } = legacyMetadata(op, batches, history);
  const result = await db.query(
    `INSERT INTO android_notes
    (tenant_id,journal,note_id,entity_id,synced_revision,created_at_ms,edited_at_ms,capture_zone,format_json,
     edit_history,provenance,deleted_revision,retired_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12::bigint IS NOT NULL THEN now() END)
    ON CONFLICT(tenant_id,journal,note_id) DO UPDATE SET synced_revision=excluded.synced_revision,
      created_at_ms=excluded.created_at_ms,edited_at_ms=excluded.edited_at_ms,capture_zone=excluded.capture_zone,
      format_json=excluded.format_json,edit_history=excluded.edit_history,provenance=excluded.provenance,
      deleted_revision=excluded.deleted_revision,retired_at=excluded.retired_at
    WHERE android_notes.entity_id=excluded.entity_id AND android_notes.synced_revision<excluded.synced_revision`,
    [
      tenant,
      op.journal,
      op.note_id,
      id,
      op.result_revision,
      op.created_at_ms,
      op.edited_at_ms,
      op.capture_zone,
      android.format_json,
      JSON.stringify(android.edit_history),
      global.provenance,
      android.deleted_revision,
    ],
  );
  if (!result.rowCount) throw new ActionConflictError('Journal revision changed.');
  const writer = new SyncWriter(db);
  const traits = traitStore(db);
  for (const [trait_name, scope] of definitions) {
    const response = { entity_id: id, trait_name, scope };
    // Edit history may duplicate text later marked secret. Never expose it to restricted graph reads.
    await traits.save(
      tenant,
      { ...response, operation_id: op.operation_id, data: scope === 'global' ? global : android },
      1,
      scope !== 'global',
    );
    if (!archived) await writer.append(auth, op.operation_id, { actionName: 'trait_set', response }, true);
  }
}

export async function saveReceipt(
  db: Client,
  key: AndroidKey,
  row: AndroidOperation | AndroidBatch,
  replay = false,
) {
  const op = 'operation_id' in row;
  await db.query(
    `INSERT INTO android_batch_receipts(tenant_id,journal,kind,receipt_id,sequence,cursor,payload)
    VALUES($1,$2,$3,$4,$5,$6,$7) ${replay ? 'ON CONFLICT DO NOTHING' : ''}`,
    [
      key.tenantId,
      key.journal,
      op ? 'operation' : 'batch',
      op ? row.operation_id : row.session_id + ':' + row.batch_number,
      op ? row.sequence : row.batch_number,
      op ? row.cursor : null,
      row,
    ],
  );
}

export async function saveFeed(db: Client, tenant: string, op: AndroidOperation, replay = false) {
  const feed = androidFeedRow(op);
  await db.query(
    `INSERT INTO android_change_feed(tenant_id,journal,sequence,cursor,entity_id,note_id,revision,
    change_kind,payload,created_at_ms,edited_at_ms,accepted_at_ms,connection_id,client_name,label)
    SELECT $1,$2,$3,$4,entity_id,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM android_notes
    WHERE tenant_id=$1 AND journal=$2 AND note_id=$5 ${replay ? 'ON CONFLICT DO NOTHING' : ''}`,
    [
      tenant,
      op.journal,
      op.sequence,
      op.cursor,
      op.note_id,
      op.result_revision,
      op.operation_kind,
      feed,
      op.created_at_ms,
      op.edited_at_ms,
      op.accepted_at_ms,
      op.created_by_connection,
      op.created_by_client,
      op.created_by_label,
    ],
  );
}

// Called under the tenant sequence lock before a DO reservation and at flush.
// Mapped streams cannot fork while D1 owns the journal.
export async function graphJournal(db: Client, tenant: string, id: string, text: string) {
  const {
    rows: [note],
  } = await db.query(
    `SELECT n.*,a.authority,a.active,a.publication_pending FROM android_notes n
    JOIN android_journal_authority a USING(tenant_id,journal) WHERE tenant_id=$1 AND entity_id=$2`,
    [tenant, id],
  );
  if (note && (note.authority !== 'postgres' || !note.active || note.publication_pending || note.retired_at))
    throw new ActionConflictError('Journal unavailable.');
  if (note) requireAndroidSize(text);
  return note;
}

export async function publishGraphEdit(
  db: Client,
  auth: ActionAuthContext,
  id: string,
  text: string | null,
  operation: string,
) {
  const { tenantId, connection } = auth;
  const note = await graphJournal(db, tenantId, id, text ?? '');
  if (!note) return;
  const { journal, note_id } = note;
  const {
    rows: [last],
  } = await db.query(
    `SELECT max(sequence) AS seq,
    (array_agg(payload->>'result_text' ORDER BY sequence DESC) FILTER
      (WHERE payload->>'note_id'=$3 AND payload->>'accepted'='1'))[1] AS body
    FROM android_batch_receipts WHERE tenant_id=$1 AND journal=$2 AND kind='operation'`,
    [tenantId, journal, note_id],
  );
  if (typeof last.body !== 'string') throw Error('Missing journal base');
  if (last.body === text) return;
  const now = Date.now();
  const web = auth.transport === 'ui';
  const op: AndroidOperation = {
    journal,
    note_id,
    sequence: Number(last.seq) + 1,
    operation_id: 'graph:' + operation,
    client: 'graph:' + connection.id,
    base_revision: Number(note.synced_revision),
    incoming_text: text ?? '',
    accepted: 1,
    result_revision: Number(note.synced_revision) + 1,
    result_text: text ?? last.body,
    cursor: crypto.randomUUID(),
    operation_kind: text === null ? 'delete' : 'edit',
    deleted_revision: null,
    request_note_id: null,
    created_at_ms: note.created_at_ms === null ? null : Number(note.created_at_ms),
    edited_at_ms: now,
    capture_zone: note.capture_zone,
    fixture_occurred_at_ms: null,
    migration_first_batch: null,
    migration_last_batch: null,
    accepted_at_ms: now,
    created_by_connection: web ? '92cc12ac-2537-4c03-92c4-cb87c390c876' : connection.id,
    created_by_client: web ? 'Activity Logger Web' : connection.clientName,
    created_by_label: connection.ownerLabel ?? (web ? connection.label : null),
    source_created_at_ms: null,
  };
  await saveAndroidMetadata(db, auth, id, op, [], note.edit_history, text === null);
  await saveReceipt(db, { tenantId, journal }, op);
  await saveFeed(db, tenantId, op);
  await db.query(
    'UPDATE android_journal_authority SET reconciliation_required=true WHERE tenant_id=$1 AND journal=$2',
    [tenantId, journal],
  );
}
