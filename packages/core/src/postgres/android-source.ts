import { canonicalJson, sha256Hex } from '../index.ts';

export type AndroidKey = { tenantId: string; journal: string };
export type AndroidOperation = {
  journal: string;
  sequence: number;
  operation_id: string;
  client: string;
  note_id: string;
  base_revision: number | null;
  incoming_text: string;
  accepted: number;
  result_revision: number | null;
  result_text: string | null;
  cursor: string | null;
  operation_kind: string;
  deleted_revision: number | null;
  request_note_id: string | null;
  created_at_ms: number | null;
  edited_at_ms: number | null;
  capture_zone: string | null;
  fixture_occurred_at_ms: number | null;
  migration_first_batch: number | null;
  migration_last_batch: number | null;
  accepted_at_ms: number | null;
  created_by_connection: string | null;
  created_by_client: string | null;
  created_by_label: string | null;
  source_created_at_ms: number | null;
};
export type AndroidBatch = { session_id: string; batch_number: number; request_body: string };
export type AndroidFeed = {
  journal: string;
  sequence: number;
  cursor: string;
  note_id: string;
  revision: number;
  text: string | null;
};
type Grant = {
  id: string;
  owner: string;
  connection: string;
  journal: string;
  dataset: string;
  label: string;
  approved_at_ms: number;
  expires_at_ms: number;
  revoked_at_ms: number | null;
};
type Approval = {
  id: string;
  owner: string;
  connection: string;
  connection_label: string;
  journal: string;
  dataset: string;
  time_field: 'created_at' | 'edited_at';
  from_at_ms: number;
  to_at_ms: number;
  time_zone: string;
  from_display: string;
  to_display: string;
  whole_days: number;
  status: 'pending' | 'approved' | 'denied' | 'executed';
  expires_at_ms: number;
  materialization_id: string | null;
  grant_id: string | null;
  credential_expires_at_ms: number | null;
};
export interface AndroidControl {
  activation: {
    journal: string;
    session_id: string;
    through_batch: number;
    through_event: number;
    manifest: string;
    cursor: string;
    active: number;
    original_phone_removed_at_ms: number | null;
  }[];
  installation: { journal: string; session_id: string; owner: string; credential_hash: string }[];
  finishes: { session_id: string; state: string; through_batch: number; cursor: string | null }[];
  withdrawn: { journal: string; note_id: string }[];
  grants: Grant[];
  requests: Approval[];
  items: {
    request_id: string;
    position: number;
    sequence: number;
    ref: string;
    cursor: string;
    date_at_ms: number;
  }[];
}
export interface AndroidExport {
  journal: string;
  active: boolean;
  control: AndroidControl;
  floor: { journal: string; sequence: number; cursor: string } | null;
  operations: AndroidOperation[];
  batches: AndroidBatch[];
  retired: { journal: string; note_id: string; revision: number }[];
  feed: AndroidFeed[];
}
interface Source<Statement> {
  prepare(sql: string): { bind(journal: string): Statement };
  batch(statements: Statement[]): Promise<{ results: unknown[] }[]>;
}

// Only the installed, promoted session can contribute fragments. Prepared and
// cancelled uploads are private even when they reuse a note ID.
export async function readAndroidD1<S>(db: Source<S>, journal: string): Promise<AndroidExport> {
  const session = 'SELECT session_id FROM migration_fixture_activation WHERE journal=?1 AND active=1';
  const queries = [
    'SELECT active FROM synced_fixture_journals WHERE journal=?1',
    'SELECT * FROM migration_fixture_activation WHERE journal=?1',
    'SELECT * FROM release_stage_installations WHERE journal=?1',
    'SELECT * FROM migration_fixture_finishes WHERE session_id IN (' + session + ')',
    'SELECT * FROM synced_fixture_deleted_notes WHERE journal=?1 ORDER BY note_id',
    'SELECT * FROM synced_read_grants WHERE journal=?1 ORDER BY id',
    'SELECT * FROM synced_query_requests WHERE journal=?1 ORDER BY id',
    'SELECT * FROM synced_query_items WHERE request_id IN (SELECT id FROM synced_query_requests WHERE journal=?1) ORDER BY request_id,position',
    'SELECT * FROM fixture_feed_floor WHERE journal=?1',
    'SELECT * FROM operations WHERE journal=?1 ORDER BY sequence',
    'SELECT * FROM staged_text_batches WHERE session_id IN (' + session + ') ORDER BY batch_number',
    'SELECT * FROM retired_notes WHERE journal=?1 ORDER BY note_id',
    'SELECT * FROM fixture_feed WHERE journal=?1 ORDER BY sequence',
  ];
  const rows = await db.batch(queries.map((q) => db.prepare(q).bind(journal)));
  if (rows.length !== queries.length || rows[0]?.results.length !== 1) throw Error('Missing journal manifest');
  const [
    manifest,
    activation,
    installation,
    finishes,
    withdrawn,
    grants,
    requests,
    items,
    floor,
    operations,
    batches,
    retired,
    feed,
  ] = rows.map((r) => r.results) as [
    { active: number }[],
    AndroidControl['activation'],
    AndroidControl['installation'],
    AndroidControl['finishes'],
    AndroidControl['withdrawn'],
    AndroidControl['grants'],
    AndroidControl['requests'],
    AndroidControl['items'],
    NonNullable<AndroidExport['floor']>[],
    AndroidOperation[],
    AndroidBatch[],
    AndroidExport['retired'],
    AndroidFeed[],
  ];
  const active =
    manifest[0]?.active === 1 && (!activation.length || activation[0]?.active === 1) && !finishes.length;
  const control = active
    ? { activation, installation, finishes, withdrawn, grants, requests, items }
    : { activation: [], installation: [], finishes: [], withdrawn: [], grants: [], requests: [], items: [] };
  return {
    journal,
    active,
    control,
    floor: active ? (floor[0] ?? null) : null,
    operations: active ? operations : [],
    batches: active ? batches : [],
    retired: active ? retired : [],
    feed: active ? feed : [],
  };
}

export function androidDigest(source: AndroidExport) {
  return sha256Hex(canonicalJson(source));
}

export function androidMigration(op: AndroidOperation, batches: AndroidBatch[]) {
  if (op.migration_first_batch === null && op.migration_last_batch === null) return;
  if (!op.migration_first_batch || !op.migration_last_batch) throw Error('Incomplete migration');
  const parts: string[] = [];
  for (let i = op.migration_first_batch; i <= op.migration_last_batch; i++) {
    const row = batches[i - 1];
    if (!row || row.batch_number !== i || !op.operation_id.startsWith(row.session_id + ':'))
      throw Error('Missing fragment');
    const batch = JSON.parse(row.request_body);
    if (
      batch.noteId !== op.note_id ||
      typeof batch.part !== 'string' ||
      row.session_id + ':' + batch.sequence !== op.operation_id
    )
      throw Error('Invalid fragment');
    parts.push(batch.part);
  }
  const note = JSON.parse(parts.join(''));
  if (
    note.id !== op.note_id ||
    note.text !== op.result_text ||
    !Array.isArray(note.history) ||
    typeof note.formatting !== 'string'
  )
    throw Error('Mismatched migration');
  return note;
}

export function androidFeedRow(op: AndroidOperation): AndroidFeed {
  if (!op.accepted || !op.cursor || !op.result_revision || op.result_text === null)
    throw Error('Invalid acceptance');
  return {
    journal: op.journal,
    sequence: op.sequence,
    cursor: op.cursor,
    note_id: op.note_id,
    revision: op.result_revision,
    text: op.operation_kind === 'delete' ? null : op.result_text,
  };
}

export function androidHeads(source: AndroidExport) {
  const heads = new Map<string, AndroidOperation>();
  for (const op of source.operations) {
    if (op.journal !== source.journal) throw Error('Invalid journal');
    if (!op.accepted) continue;
    const previous = heads.get(op.note_id);
    if (previous?.operation_kind === 'delete' || (previous?.result_revision ?? 0) + 1 !== op.result_revision)
      throw Error('Invalid revision chain');
    heads.set(op.note_id, op);
  }
  return heads;
}
