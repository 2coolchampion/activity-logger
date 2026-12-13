import { requireAndroidSize } from './android-size.ts';
import { graphJournal, publishGraphEdit } from './android-graph.ts';
import type { Client } from 'pg';
import type { PostgresActionStore } from './index.ts';
import { redactProjection, loroEngine, type TextStreamDocument } from '@activity-logger/text-stream';
import {
  ActionError,
  ActionConflictError,
  ActionForbiddenError,
  ActionNotFoundError,
  ActionValidationError,
  canReadSecrets,
  canonicalJson,
  filterText,
  selectionPreview,
  sha256Hex,
  type ActionAuthContext,
  type TextEdit,
  type TextProjection,
  type TextReceipt,
  type TextStore,
} from '../index.ts';
import { allowed } from './visibility.ts';
import { lockSequence, type SyncWriter } from './sync-write.ts';

export function projectionPending(): never {
  throw new ActionError(503, 'projection_pending', 'Text projection pending.');
}
export function ready(
  row:
    | { intact: boolean; projection_status: string; projected_revision: string; accepted_revision: string }
    | undefined,
) {
  if (
    !row ||
    !row.intact ||
    row.projection_status !== 'ready' ||
    row.projected_revision !== row.accepted_revision
  )
    projectionPending();
  return Number(row.projected_revision);
}

// Read text and markers in one MVCC snapshot. A later promotion also protects
// every earlier log entry. Neither snapshots nor anchors enter the read model.
async function projectionRows(
  db: Client,
  auth: ActionAuthContext,
  ids?: string[],
  streamer = false,
) {
  const mask = streamer || !canReadSecrets(auth.scopes);
  const { rows } = await db.query(
    `SELECT s.*,t.plain_text,
    EXISTS(SELECT 1 FROM entity_text_spans m WHERE m.tenant_id=s.tenant_id AND m.entity_id=s.entity_id
      AND m.span_entity_id=ANY($2)) AS excluded,
    coalesce((SELECT jsonb_agg(jsonb_build_object('span_id',m.span_id,'label',m.label,'label_redacted',m.label_redacted,
      'is_secret',m.is_secret OR p.is_secret OR p.deleted_at IS NOT NULL OR p.entity_id=ANY($2),
      'start_utf16',start_utf16,'end_utf16',end_utf16,'start_unicode',start_unicode,'end_unicode',end_unicode)
      ORDER BY m.sort_order) FROM entity_text_spans m JOIN entities p
      ON p.tenant_id=m.tenant_id AND p.entity_id=m.span_entity_id
      WHERE m.tenant_id=s.tenant_id AND m.entity_id=s.entity_id AND end_utf16>start_utf16),'[]') AS spans
    FROM text_projection_state s JOIN entities e USING(tenant_id,entity_id)
    LEFT JOIN entity_text_streams t USING(tenant_id,entity_id)
    WHERE s.tenant_id=$1 AND ${allowed('e')} AND ($4::uuid[] IS NULL OR s.entity_id=ANY($4)) ORDER BY s.entity_id`,
    [auth.tenantId, auth.excludedEntityIds, !mask, ids],
  );
  return { rows, mask };
}

export async function projections(
  db: Client,
  auth: ActionAuthContext,
  ids?: string[],
  streamer = false,
): Promise<TextProjection[]> {
  const { rows, mask } = await projectionRows(db, auth, ids, streamer);
  return rows.map((row) => ({
    entity_id: row.entity_id,
    revision: ready(row),
    ...filterText(row, mask || row.excluded),
  }));
}

export interface StreamJob {
  auth: ActionAuthContext;
  receipt: TextReceipt;
  snapshot: Uint8Array;
  digest: string;
  secret: boolean;
}
type Update = { entity_id: string; operation_id: string; bytes: Uint8Array };
type Stage = (job: StreamJob) => Promise<void>;

export class PostgresTextStreams implements TextStore {
  private readonly db: Client;
  private readonly writer: SyncWriter;
  stage?: Stage;
  journalInbound = false;
  minimumRevision = 0;
  checkRevision?: (id: string, revision: number) => Promise<void>;
  private readonly operations: Pick<PostgresActionStore, 'lockOperation' | 'saveOperation'>;
  constructor(db: Client, writer: SyncWriter, operations: PostgresTextStreams['operations']) {
    this.operations = operations;
    this.db = db;
    this.writer = writer;
  }

  async selection(auth: ActionAuthContext, id: string, revision: number, start: number, end: number) {
    const { rows: [row], mask } = await projectionRows(this.db, auth, [id]);
    if (!row || ready(row) !== revision || start >= end || end > row.plain_text.length) return;
    await this.checkRevision?.(id, revision);
    // Map the original selection through redaction before slicing. A protected
    // range can change the length of the text on either side of the selection.
    return selectionPreview(row, start, end, mask || row.excluded);
  }

  async read(auth: ActionAuthContext, id: string, streamer: boolean) {
    const [row] = await projections(this.db, auth, [id], streamer);
    if (row && row.revision < this.minimumRevision) projectionPending();
    if (row) return row;
    await this.parent(auth, id, streamer);
    return projectionPending();
  }
  async search(auth: ActionAuthContext, query: string, streamer: boolean) {
    const rows = await projections(this.db, auth, undefined, streamer);
    if (this.checkRevision)
      await Promise.all(rows.map((row) => this.checkRevision?.(row.entity_id, row.revision)));
    return rows.filter((row) => row.plain_text.toLowerCase().includes(query.toLowerCase())).slice(0, 100);
  }
  async parent(auth: ActionAuthContext, id: string, streamer = false) {
    const result = await this.db.query(
      `SELECT 1 FROM entities e WHERE tenant_id=$1 AND ${allowed('e', this.journalInbound)} AND entity_id=$4 FOR SHARE`,
      [auth.tenantId, auth.excludedEntityIds, !streamer && canReadSecrets(auth.scopes), id],
    );
    if (!result.rowCount) throw new ActionNotFoundError();
    if (
      auth.excludedEntityIds.length &&
      (
        await this.db.query(
          'SELECT 1 FROM entity_text_spans WHERE tenant_id=$1 AND entity_id=$2 AND span_entity_id=ANY($3::uuid[]) LIMIT 1',
          [auth.tenantId, id, auth.excludedEntityIds],
        )
      ).rowCount
    )
      throw new ActionNotFoundError();
  }
  async snapshot(auth: ActionAuthContext, id: string) {
    await this.parent(auth, id);
    const row = (
      await this.db.query(
        `SELECT s.*,t.snapshot_bytes FROM text_projection_state s
        LEFT JOIN entity_text_streams t USING(tenant_id,entity_id)
        WHERE tenant_id=$1 AND entity_id=$2`,
        [auth.tenantId, id],
      )
    ).rows[0];
    if (Number(row?.projected_revision ?? 0) < this.minimumRevision) projectionPending();
    if (!row) return { revision: 0, snapshot: undefined };
    return { revision: ready(row), snapshot: new Uint8Array(row.snapshot_bytes) };
  }

  async edit(auth: ActionAuthContext, input: TextEdit | Update) {
    const { tenantId: tenant } = auth;
    const id = input.entity_id.toLowerCase(),
      op = input.operation_id;
    const full = canReadSecrets(auth.scopes);
    if (
      !auth.scopes.includes('graph:write') ||
      (!full && ('bytes' in input || ('label' in input && (input.is_secret || input.label === '#secret'))))
    )
      throw new ActionForbiddenError();
    const prior = await this.operations.lockOperation(tenant, op);
    await lockSequence(this.db, tenant);
    await this.parent(auth, id);
    // Authorize the original operation before comparing any candidate payload.
    if (prior && !full) {
      if (prior.replayMeta?.sawSecret) throw new ActionForbiddenError();
      if (prior.actionName === 'text_patch' || prior.actionName === 'text_promote') {
        const original = String(prior.response.entity_id);
        await this.parent(auth, original);
        const protectedStream = await this.db.query(
          `SELECT 1 FROM entity_text_spans m JOIN entities p
           ON p.tenant_id=m.tenant_id AND p.entity_id=m.span_entity_id
           WHERE m.tenant_id=$1 AND m.entity_id=$2
             AND (m.is_secret OR p.is_secret OR p.deleted_at IS NOT NULL) LIMIT 1`,
          [tenant, original],
        );
        if (protectedStream.rowCount) throw new ActionForbiddenError();
      }
    }
    const digest = await sha256Hex(
      'bytes' in input ? 'ws:' + id + ':' + Array.from(input.bytes).join(',') : canonicalJson(input),
    );
    const actionName = 'label' in input ? 'text_promote' : 'text_patch';
    if (prior) {
      if (prior.actionName !== actionName || prior.payloadSha256 !== digest)
        throw new ActionConflictError('operation_id already used.');
      const receipt = prior.response as TextReceipt;
      if (receipt.span_entity_id) await this.parent(auth, receipt.span_entity_id);
      if (!this.writer.seq) projectionPending();
      return receipt;
    }
    const { revision, snapshot } = await this.snapshot(auth, id);
    if ('base_revision' in input && input.base_revision !== revision)
      throw new ActionConflictError('Text revision changed.');
    // The graph policy can change independently of the Loro marks.
    // Resolve restricted edits in the coordinates of the redacted read.
    const stored = await this.db.query(
      `SELECT m.span_id,m.is_secret,m.start_utf16,m.end_utf16,m.end_utf16>m.start_utf16 AS active,
       p.is_secret OR p.deleted_at IS NOT NULL AS hidden
       FROM entity_text_spans m JOIN entities p ON p.tenant_id=m.tenant_id AND p.entity_id=m.span_entity_id
       WHERE m.tenant_id=$1 AND m.entity_id=$2`,
      [tenant, id],
    );
    const known = new Map(stored.rows.map((r) => [r.span_id, r]));
    const doc = loroEngine.create(snapshot);
    const receipt: TextReceipt = { entity_id: id, operation_id: op, revision: revision + 1 };
    let job: StreamJob;
    try {
      const before = doc.project();
      const live = new Map(before.spans.map((s) => [s.spanId, s]));
      for (const row of stored.rows) {
        if (row.active && (row.is_secret || row.hidden)) {
          const marker = live.get(row.span_id);
          if (
            !marker ||
            marker.startUtf16 !== row.start_utf16 ||
            marker.endUtf16 !== row.end_utf16 ||
            (row.is_secret && !marker.isSecret)
          )
            projectionPending();
        }
      }
      // Track deletions in the previous revision's coordinates. An unrelated
      // insert or formatting change cannot authorize losing a protected mark.
      const deletions: { start: number; end: number }[] = [];
      if ('bytes' in input) {
        const base = doc.version();
        doc.applyUpdate(input.bytes, (delta) => {
          let offset = 0;
          for (const op of delta) {
            if ('retain' in op) offset += op.retain;
            if ('delete' in op) {
              deletions.push({ start: offset, end: offset + op.delete });
              offset += op.delete;
            }
          }
        });
        // Undo creates new character IDs. A peer deleting before it saw a
        // promotion cannot restore its mark. Reject before making it dormant,
        // including partial deletes and combined delete/undo updates.
        const atRisk = stored.rows.some(
          (row) =>
            (row.is_secret || row.hidden) &&
            (!row.active ||
              deletions.some(({ start, end }) => start < row.end_utf16 && end > row.start_utf16)),
        );
        if (atRisk && !doc.changesFollow(base))
          throw new ActionConflictError('Concurrent protected text edit.');
      } else {
        let { start_utf16: start, end_utf16: end } = input;
        if (!full && snapshot) {
          // Keep secret IDs only inside the edit coordinate mapper.
          const masked = redactProjection({
            ...before,
            spans: before.spans.map((s) => ({
              ...s,
              isSecret: s.isSecret || known.get(s.spanId)?.hidden || known.get(s.spanId)?.is_secret,
            })),
          });
          let shift = 0,
            right = 0;
          const protectedRanges = [];
          for (const span of masked.spans) {
            if (!span.isSecret) continue;
            if (start < span.endUtf16 && end > span.startUtf16) throw new ActionForbiddenError();
            const source = live.get(span.spanId);
            if (!source) projectionPending();
            protectedRanges.push(source);
            if (start >= span.endUtf16 && source.endUtf16 > right) {
              right = source.endUtf16;
              shift = right - span.endUtf16;
            }
          }
          start += shift;
          end += shift;
          if (protectedRanges.some((s) => start < s.endUtf16 && end > s.startUtf16))
            throw new ActionForbiddenError();
        }
        if (!full && before.spans.some((s) => s.isSecret && start < s.endUtf16 && end > s.startUtf16))
          throw new ActionForbiddenError();
        if ('text' in input) {
          deletions.push({ start, end });
          doc.replace(start, end, input.text);
        } else {
          receipt.span_id = crypto.randomUUID();
          receipt.span_entity_id = crypto.randomUUID();
          receipt.edge_id = crypto.randomUUID();
          doc.promote({
            spanId: receipt.span_id,
            startUtf16: start,
            endUtf16: end,
            label: input.label,
            isSecret: input.is_secret,
          });
        }
      }
      const projection = doc.project();
      if (projection.plainText.includes('\0')) throw new ActionValidationError();
      if (projection.spans.some((s) => s.label.includes('\0') || !s.label.isWellFormed()))
        throw new ActionValidationError();
      const projected = new Map(projection.spans.map((s) => [s.spanId, s]));
      for (const row of stored.rows) {
        const marker = projected.get(row.span_id);
        if (row.is_secret && marker && !marker.isSecret) projectionPending();
        if (row.active && (row.is_secret || row.hidden) && !marker) {
          if (!full) throw new ActionForbiddenError();
          if (!deletions.some(({ start, end }) => start <= row.start_utf16 && end >= row.end_utf16))
            projectionPending();
        }
      }
      if (projection.spans.some((s) => s.spanId !== receipt.span_id && !known.has(s.spanId)))
        throw new ActionValidationError();
      if (!this.journalInbound && (await graphJournal(this.db, tenant, id, projection.plainText))) {
        // Reject before the DO accepts an outbox job, including promotions
        // and raw WebSocket updates that change a protected range.
        const visible = redactProjection({
          ...projection,
          spans: projection.spans.map((s) => ({
            ...s,
            isSecret: s.isSecret || !!known.get(s.spanId)?.hidden || !!known.get(s.spanId)?.is_secret,
          })),
        });
        requireAndroidSize(visible.plainText);
      }
      job = {
        auth,
        receipt,
        digest,
        snapshot: doc.exportSnapshot(),
        secret: projection.spans.some((s) => s.spanId === receipt.span_id && s.isSecret),
      };
    } catch (error) {
      if (error instanceof ActionError) throw error;
      throw new ActionValidationError();
    } finally {
      doc.dispose();
    }
    // Persist the recoverable intent before committing the SQL fence. If
    // COMMIT rolls back, repair finds no matching reservation and discards it.
    await this.db.query(
      `INSERT INTO entity_text_streams(tenant_id,entity_id,snapshot_bytes,accepted_revision,projection_status,pending_operation_id,pending_snapshot_hash)
      VALUES($1,$2,$3,$4,'pending',$5,sha256($6::bytea)) ON CONFLICT(tenant_id,entity_id) DO UPDATE SET
      accepted_revision=$4,projection_status='pending',pending_operation_id=$5,pending_snapshot_hash=excluded.pending_snapshot_hash`,
      [tenant, id, new Uint8Array(), receipt.revision, op, job.snapshot],
    );
    await this.operations.saveOperation(auth, op, {
      actionName,
      payloadSha256: digest,
      response: receipt,
      replayMeta: { sawSecret: full || job.secret || stored.rows.some((r) => r.is_secret || r.hidden) },
    });
    if (this.stage) await this.stage(job);
    else await this.flush(job);
    return receipt;
  }

  async flush(job: StreamJob, accept?: Stage) {
    const { auth, receipt, digest, secret } = job;
    const { entity_id: id, operation_id: op, revision, span_id, span_entity_id, edge_id } = receipt;
    const tenant = auth.tenantId;
    await lockSequence(this.db, tenant);
    // Bind the outbox to the authorized edit and verify the previous
    // projection again across the reservation / flush transaction boundary.
    const invalid = await this.db.query(
      `SELECT 1 FROM entity_text_streams s JOIN text_projection_integrity i USING(tenant_id,entity_id)
       WHERE tenant_id=$1 AND entity_id=$2 AND pending_operation_id=$3 AND
         (NOT EXISTS (SELECT 1 FROM action_operations a
            WHERE a.tenant_id=s.tenant_id AND a.operation_id=$3 AND a.payload_sha256=$5
              AND a.response_json=$6::jsonb AND a.sync_seq IS NULL)
          OR pending_snapshot_hash IS DISTINCT FROM sha256($4::bytea)
          OR (projected_revision>0 AND projection_digest IS DISTINCT FROM i.digest))`,
      [tenant, id, op, job.snapshot, digest, receipt],
    );
    if (invalid.rowCount) projectionPending();
    const result = await this.db.query(
      `UPDATE entity_text_streams SET projected_revision=$3,
      snapshot_bytes=$4,projection_status='ready',pending_operation_id=NULL,pending_snapshot_hash=NULL,updated_at=now()
      WHERE tenant_id=$1 AND entity_id=$2 AND accepted_revision=$3 AND pending_operation_id=$5`,
      [tenant, id, revision, job.snapshot, op],
    );
    if (!result.rowCount) {
      const replay = await this.db.query(
        `SELECT sync_seq FROM text_stream_commits c JOIN action_operations a USING(tenant_id,operation_id)
         WHERE tenant_id=$1 AND c.entity_id=$2 AND operation_id=$3 AND revision=$4 AND a.payload_sha256=$5`,
        [tenant, id, op, revision, digest],
      );
      if (!replay.rows.length) return false;
      this.writer.seq = Number(replay.rows[0].sync_seq);
      return true;
    }
    // The reservation has committed. This transaction can still roll back,
    // so the coordinator retains the accepted image until the receipt commits.
    await accept?.(job);
    const doc = loroEngine.create(job.snapshot);
    try {
      await this.project(job, doc);
      if (!this.journalInbound) await publishGraphEdit(this.db, auth, id, doc.text, op);
    } finally {
      doc.dispose();
    }
    await this.db.query(
      `INSERT INTO text_stream_commits(tenant_id,entity_id,operation_id,revision,span_id,span_entity_id,edge_id,response_json)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenant, id, op, revision, span_id, span_entity_id, edge_id, { receipt, digest, secret }],
    );
    await this.db.query('UPDATE action_operations SET sync_seq=$3 WHERE tenant_id=$1 AND operation_id=$2', [
      tenant,
      op,
      this.writer.seq,
    ]);
    return true;
  }

  // Compound graph actions already hold the tenant sequence lock. A new
  // stream has no prior peers or pending edit to stage in the text outbox.
  async initialize(auth: ActionAuthContext, id: string, operation_id: string, doc: TextStreamDocument) {
    const receipt = { entity_id: id, operation_id, revision: 1 };
    await this.db.query(
      `INSERT INTO entity_text_streams(tenant_id,entity_id,snapshot_bytes,accepted_revision,projected_revision)
       VALUES($1,$2,$3,1,1)`,
      [auth.tenantId, id, doc.exportSnapshot()],
    );
    await this.project({ auth, receipt }, doc, true);
    await this.db.query(
      `INSERT INTO text_stream_commits(tenant_id,entity_id,operation_id,revision,response_json)
       VALUES($1,$2,$3,1,$4)`,
      [auth.tenantId, id, operation_id, { receipt }],
    );
  }

  private async project(
    { auth, receipt }: Pick<StreamJob, 'auth' | 'receipt'>,
    doc: TextStreamDocument,
    initialize = false,
  ) {
    const { entity_id: id, operation_id: op, span_id } = receipt;
    const tenant = auth.tenantId;
    const { plainText, spans } = doc.project();
    const log = (actionName: string, response: Record<string, unknown>) =>
      this.writer.append(auth, op, { actionName, response }, true);
    await this.db.query('UPDATE entity_text_streams SET plain_text=$3 WHERE tenant_id=$1 AND entity_id=$2', [
      tenant,
      id,
      plainText,
    ]);
    const mappings: Record<string, { entity: string; edge: string }> = {};
    if (span_id && !spans.some((s) => s.spanId === span_id)) throw new ActionValidationError();
    for (const marker of spans) {
      if (!initialize && marker.spanId !== span_id) continue;
      const span_entity_id = receipt.span_entity_id ?? crypto.randomUUID();
      const edge_id = receipt.edge_id ?? crypto.randomUUID();
      mappings[marker.spanId] = { entity: span_entity_id, edge: edge_id };
      await this.db.query('INSERT INTO entities(tenant_id,entity_id,is_secret) VALUES($1,$2,$3)', [
        tenant,
        span_entity_id,
        marker.isSecret,
      ]);
      await this.db.query(
        `INSERT INTO edges(tenant_id,edge_id,source_id,target_id,relation_type,is_secret)
        VALUES($1,$2,$3,$4,'contains_span',$5)`,
        [tenant, edge_id, id, span_entity_id, marker.isSecret],
      );
      await log('entity_create', { entity_id: span_entity_id });
      await log('edge_create', {
        source_id: id,
        target_id: span_entity_id,
        relation_type: 'contains_span',
        scope: 'global',
      });
    }
    // Keep dormant mappings for undo. Empty ranges never participate in reads.
    await this.db.query(
      `UPDATE entity_text_spans SET start_utf16=0,end_utf16=0,start_unicode=0,end_unicode=0
      WHERE tenant_id=$1 AND entity_id=$2 AND NOT (span_id=ANY($3::text[]))`,
      [tenant, id, spans.map((s) => s.spanId)],
    );
    const markers = spans.map((s, sort_order) => ({
      span_id: s.spanId,
      sort_order,
      start_utf16: s.startUtf16,
      end_utf16: s.endUtf16,
      start_unicode: s.startUnicode,
      end_unicode: s.endUnicode,
      is_secret: s.isSecret,
      label: s.label,
      anchor_json: doc.anchor(s.spanId),
    }));
    await this.db.query(
      `INSERT INTO entity_text_spans AS stored(tenant_id,entity_id,span_id,sort_order,start_utf16,end_utf16,
         start_unicode,end_unicode,is_secret,label,anchor_json,span_entity_id,edge_id)
       SELECT $1,$2,m.*,coalesce(old.span_entity_id,($4::jsonb->m.span_id->>'entity')::uuid),
         CASE WHEN old.span_id IS NULL THEN ($4::jsonb->m.span_id->>'edge')::uuid ELSE old.edge_id END
       FROM jsonb_to_recordset($3::jsonb) AS m(span_id text,sort_order int,start_utf16 int,end_utf16 int,
         start_unicode int,end_unicode int,is_secret boolean,label text,anchor_json jsonb)
       LEFT JOIN entity_text_spans old ON old.tenant_id=$1 AND old.entity_id=$2 AND old.span_id=m.span_id
       ON CONFLICT (tenant_id,entity_id,span_id) DO UPDATE SET
         sort_order=excluded.sort_order,start_utf16=excluded.start_utf16,end_utf16=excluded.end_utf16,
         start_unicode=excluded.start_unicode,end_unicode=excluded.end_unicode,
         is_secret=stored.is_secret OR excluded.is_secret,label=excluded.label,anchor_json=excluded.anchor_json,
         revision=stored.revision+1,updated_at=now()`,
      [tenant, id, JSON.stringify(markers), mappings],
    );
    await this.writer.sealProjection(tenant, id);
    await log('text_stream', receipt);
  }
}
