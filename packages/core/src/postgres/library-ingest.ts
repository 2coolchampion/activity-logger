import {
  ActionForbiddenError,
  ActionValidationError,
  ActionNotFoundError,
  canonicalJson,
  sha256Hex,
  type LibraryProvider,
  type UploadIntent,
  type MediaVariant,
  type PrivateAsset,
  type LibraryItem,
} from '../index.ts';
import { type Document, type LibraryGraph, requireMatch, conflict } from './library-graph.ts';
import { space } from './library-search.ts';

interface Stage {
  operation_id: string;
  mime: string;
  size: number;
  sha256: string;
}
interface Source {
  operation_id: string;
  source_id: string;
  source_version: string;
  base_revision: number;
  captured_at: string;
  upload_id?: string;
  text?: string;
  turns?: { id: string; text: string; role: string; at?: string }[];
}
export function upload(row: Record<string, unknown>): UploadIntent {
  if (!row || row.attached_to || Number(row.expires_at) <= Date.now()) throw new ActionNotFoundError();
  return {
    tenantId: String(row.tenant_id),
    uploadId: String(row.upload_id),
    mime: String(row.mime),
    sha256: String(row.sha256),
    size: Number(row.size),
    expiresAt: (row.expires_at as Date).toISOString(),
  };
}
export async function stage(g: LibraryGraph, p: LibraryProvider, input: Stage) {
  if (!p.sign) throw new ActionForbiddenError();
  const fingerprint = await sha256Hex(canonicalJson(input));
  const { actorId, connection } = g.auth;
  const prior = await g.store.lockOperation(g.tenant, input.operation_id);
  if (prior && (prior.actionName !== 'media_stage' || prior.payloadSha256 !== fingerprint)) conflict();
  const row = (
    await g.db.query(
      `INSERT INTO media_staging
    (tenant_id,operation_id,fingerprint,actor_id,connection_id,sha256,mime,size,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '5 minutes')
    ON CONFLICT(tenant_id,operation_id) DO UPDATE SET operation_id=excluded.operation_id
    RETURNING *`,
      [
        g.tenant,
        input.operation_id,
        fingerprint,
        actorId,
        connection.id,
        input.sha256,
        input.mime,
        input.size,
      ],
    )
  ).rows[0];
  if (row.actor_id !== actorId || row.connection_id !== connection.id) throw new ActionForbiddenError();
  requireMatch(row.fingerprint, fingerprint);
  const intent = upload(row);
  if (!prior)
    await g.store.saveOperation(g.auth, input.operation_id, {
      actionName: 'media_stage',
      payloadSha256: fingerprint,
      response: { upload_id: intent.uploadId },
    });
  return { upload_id: intent.uploadId, expires_at: intent.expiresAt, ...(await p.sign(intent)) };
}
export function asset(doc: Document, tenantId: string, variant: MediaVariant): PrivateAsset {
  if (variant === 'candy') {
    if (!doc.candy_asset) throw new ActionNotFoundError();
    const { sha256, mime } = doc.candy_asset;
    return { tenantId, sha256, mime };
  }
  if (
    !doc.mime ||
    !doc.digest ||
    !['image', 'voice'].includes(doc.item.kind) ||
    (variant !== 'original' && doc.item.kind !== 'image')
  )
    throw new ActionNotFoundError();
  return { tenantId, sha256: doc.digest, mime: doc.mime };
}
export function document(
  item: LibraryItem,
  parent_id: string | null = null,
  ordinal: number | null = null,
): Document {
  return {
    entity_id: item.entity_id,
    generation: crypto.randomUUID(),
    item,
    parent_id,
    ordinal,
    digest: null,
    mime: null,
    candy_asset: null,
  };
}
export function receipt(doc: Document, job_id?: string) {
  return { entity_id: doc.entity_id, revision: doc.item.revision, status: doc.item.status, job_id };
}
// Rebind only vectors from the exact snapshot being refreshed. Replacement
// imports and changed projections must never revive an earlier embedding.
export async function refresh(g: LibraryGraph, p: LibraryProvider, doc: Document) {
  const previous = doc.generation;
  doc.generation = crypto.randomUUID();
  await g.db.query(
    'UPDATE source_vectors SET generation=$4 WHERE tenant_id=$1 AND entity_id=$2 AND generation=$3',
    [g.tenant, doc.entity_id, previous, doc.generation],
  );
  return enqueue(g, p, doc);
}
async function enqueue(g: LibraryGraph, p: LibraryProvider, doc: Document) {
  await g.db.query(
    `WITH superseded AS (
      UPDATE source_jobs SET state='failed' WHERE tenant_id=$1 AND entity_id=$2
      AND kind='enrich' AND state IN ('pending','running') RETURNING job_id
    ) DELETE FROM visual_cache WHERE tenant_id=$1 AND claim IN (SELECT job_id FROM superseded)
      AND facts IS NULL`,
    [g.tenant, doc.entity_id],
  );
  const external = doc.item.kind !== 'text' || !!space(p);
  const allowed = external && g.auth.scopes.includes('graph:read') && (await p.consent?.(g.auth));
  doc.item.status = allowed ? 'pending' : external ? 'failed' : 'ready';
  await g.save(doc);
  return receipt(doc, allowed ? await g.job(doc.entity_id, doc.generation, 'enrich') : undefined);
}
export async function ingest(g: LibraryGraph, p: LibraryProvider, input: Source, verified?: unknown) {
  const { source_id, source_version, turns, captured_at, base_revision } = input;
  if (
    turns &&
    (new Set(turns.map((t) => t.id)).size !== turns.length ||
      turns.reduce((n, t) => n + t.text.length, 0) > 262144)
  )
    throw new ActionValidationError();
  const { actorId, connection } = g.auth;
  let intent: UploadIntent | undefined;
  if (input.upload_id) {
    if (!p.finalize) throw new ActionForbiddenError();
    intent = upload(
      (
        await g.db.query(
          `SELECT * FROM media_staging WHERE tenant_id=$1 AND upload_id=$2
      AND actor_id=$3 AND connection_id=$4 FOR UPDATE`,
          [g.tenant, input.upload_id, actorId, connection.id],
        )
      ).rows[0],
    );
    if (verified !== canonicalJson(intent)) throw new ActionForbiddenError();
    if (!p.enabled() || Date.parse(intent.expiresAt) <= Date.now()) throw new ActionForbiddenError();
  }
  const original = {
    text: input.text,
    turns,
    captured_at,
    sha256: intent?.sha256,
    mime: intent?.mime,
    size: intent?.size,
  };
  const digest = await sha256Hex(canonicalJson(original));
  const previous = (
    await g.db.query('SELECT entity_id FROM source_documents WHERE tenant_id=$1 AND source_id=$2', [
      g.tenant,
      source_id,
    ])
  ).rows[0];
  const prior = previous ? await g.document(previous.entity_id) : undefined;
  const entity_id = prior?.entity_id ?? (await g.create());
  if (intent)
    await g.db.query('UPDATE media_staging SET attached_to=$3 WHERE tenant_id=$1 AND upload_id=$2', [
      g.tenant,
      intent.uploadId,
      entity_id,
    ]);
  if (prior?.item.source_version === source_version) {
    const row = (
      await g.db.query(
        'SELECT digest FROM source_originals WHERE tenant_id=$1 AND source_id=$2 AND source_version=$3',
        [g.tenant, source_id, source_version],
      )
    ).rows[0];
    requireMatch(row?.digest, digest);
    return receipt(prior);
  }
  requireMatch(prior?.item.revision ?? 0, base_revision);
  if (prior) {
    const children = await g.children(entity_id);
    const old = await g.db.query(
      'UPDATE source_documents SET active=false WHERE tenant_id=$1 AND parent_id=$2 AND active',
      [g.tenant, entity_id],
    );
    if (old.rowCount !== children.length) throw new ActionForbiddenError();
    for (const child of children)
      await g.writer.deleteAndLog(g.auth, g.operation, { entity_id: child.entity_id });
  }
  if (
    !(
      await g.db.query(
        `INSERT INTO source_originals
    (tenant_id,source_id,source_version,entity_id,digest,original,actor_id,connection_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [g.tenant, source_id, source_version, entity_id, digest, original, actorId, connection.id],
      )
    ).rowCount
  )
    conflict();
  const revision = prior ? await g.advance(entity_id, base_revision) : 1;
  const doc = document({
    entity_id,
    revision,
    kind: turns ? 'conversation' : intent ? (intent.mime.startsWith('audio/') ? 'voice' : 'image') : 'text',
    status: 'ready',
    text: input.text ?? '',
    source_ids: [],
    source_id,
    source_version,
    captured_at,
  });
  doc.digest = intent?.sha256 ?? digest;
  doc.mime = intent?.mime ?? null;
  if (prior) {
    await g.db.query('DELETE FROM source_vectors WHERE tenant_id=$1 AND entity_id=$2', [g.tenant, entity_id]);
    if (prior.item.candy?.locked) {
      doc.item.candy = prior.item.candy;
      doc.candy_asset = prior.candy_asset;
    } else if (prior.item.candy) await g.trait(entity_id, '#candy', { locked: false, private_asset: false });
  }
  if (turns) {
    for (const [ordinal, t] of turns.entries()) {
      const child = await g.create();
      const turn = document(
        {
          entity_id: child,
          revision: 1,
          source_ids: [entity_id],
          kind: 'turn',
          status: 'ready',
          text: t.text,
          role: t.role,
          source_id: t.id,
          source_version,
          captured_at: t.at ?? captured_at,
        },
        entity_id,
        ordinal,
      );
      await g.save(turn);
      await g.edge(entity_id, child, 'includes', ordinal, { order: ordinal });
      doc.item.source_ids.push(child);
    }
  }
  return enqueue(g, p, doc);
}

// Backfill never reads snapshots or edits the source stream. The projection
// integrity view seals anchored ranges, and Streamer Mode is unconditional.
export async function backfill(
  g: LibraryGraph,
  p: LibraryProvider,
  id: string,
  revision: number,
  textRevision: number,
) {
  await g.allowed(id, true);
  const entity = await g.store.findEntity(g.tenant, id, true);
  if (
    !entity ||
    (
      await g.db.query(
        `SELECT 1 FROM android_notes WHERE tenant_id=$1 AND entity_id=$2
    UNION ALL SELECT 1 FROM source_documents WHERE tenant_id=$1 AND entity_id=$2 AND stream_revision IS NULL`,
        [g.tenant, id],
      )
    ).rowCount
  )
    throw new ActionNotFoundError();
  requireMatch(entity.revision, revision);
  const projection = await g.store.text.read(g.auth, id, true);
  requireMatch(projection.revision, textRevision);
  await g.store.text.checkRevision?.(id, textRevision);
  const doc = document({
    entity_id: id,
    revision,
    kind: 'text',
    status: 'ready',
    text: projection.plain_text,
    source_ids: [],
  });
  const prior = (
    await g.db.query<Document & { stream_revision: string }>(
      'SELECT * FROM source_documents WHERE tenant_id=$1 AND entity_id=$2 AND stream_revision IS NOT NULL',
      [g.tenant, id],
    )
  ).rows[0];
  if (prior && Number(prior.stream_revision) === textRevision && prior.item.text === doc.item.text)
    return refresh(g, p, await g.document(id));
  if (prior?.item.candy?.locked) {
    doc.item.candy = prior.item.candy;
    doc.candy_asset = prior.candy_asset;
  } else if (prior?.item.candy) await g.trait(id, '#candy', { locked: false, private_asset: false });
  const result = await enqueue(g, p, doc);
  await g.db.query('UPDATE source_documents SET stream_revision=$3 WHERE tenant_id=$1 AND entity_id=$2', [
    g.tenant,
    id,
    textRevision,
  ]);
  await g.document(id);
  return result;
}
