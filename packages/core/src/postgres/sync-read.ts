import { projections, projectionPending, ready } from './text-streams.ts';
import type { Client } from 'pg';
import {
  ActionForbiddenError,
  ActionValidationError,
  canReadSecrets,
  lazyIndex,
  satisfiesScopes,
  sha256Hex,
  type ActionAuthContext,
  type SyncDeltaEntry,
  type SyncPullResponse,
  type SyncSnapshot,
  type SyncTrait,
} from '../index.ts';
import { allowed, permissions } from './visibility.ts';

export interface PullOptions {
  afterSeq: number;
  limit?: number;
  includeLazy?: boolean;
  entityIds?: string[];
}
export async function partition(auth: ActionAuthContext) {
  const excluded = [...new Set(auth.excludedEntityIds.map((id) => id.toLowerCase()))].sort();
  return {
    tenantId: auth.tenantId,
    policyFingerprint: await sha256Hex(
      JSON.stringify([auth.tenantId, canReadSecrets(auth.scopes), excluded, auth.credentialEpoch]),
    ),
  };
}

const authorized = `tenant_id=$1 AND NOT (deps && $2::uuid[]) AND ($3 OR NOT is_secret)
 AND NOT EXISTS (SELECT 1 FROM android_hidden_entities h WHERE h.tenant_id=$1 AND h.entity_id=ANY(deps))`;
const projection = `CASE WHEN kind='trait' AND policy='lazy' AND NOT $5::boolean
 THEN payload-'data' ELSE payload END`;
export async function lazy(
  db: Client,
  auth: ActionAuthContext,
  id: string,
  names?: string[],
): Promise<SyncTrait[]> {
  const { rows } = await db.query(
    `SELECT payload FROM graph_sync_records WHERE ${authorized}
 AND entity_id=$4 AND kind='trait' AND policy='lazy' AND ($5::text[] IS NULL OR payload->>'trait_name'=ANY($5)) ORDER BY key`,
    [...permissions(auth), id, names],
  );
  return rows.map((r) => r.payload);
}
export async function pull(
  db: Client,
  auth: ActionAuthContext,
  { afterSeq, limit = 250, entityIds, includeLazy = false }: PullOptions,
  checkRevision?: (id: string, revision: number) => Promise<void>,
): Promise<SyncPullResponse> {
  if (
    !Number.isSafeInteger(afterSeq) ||
    afterSeq < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new ActionValidationError();
  const state = (await db.query('SELECT * FROM tenant_sync_state WHERE tenant_id=$1', [auth.tenantId]))
    .rows[0];
  const latestSeq = Number(state?.last_seq ?? 0);
  const common = { ...(await partition(auth)), compactionFloorSeq: Number(state?.compaction_floor_seq ?? 0) };
  // Reservations do not advance sync_log. Fence the entire visible partition
  // even for an empty or filtered page, without loading every plaintext body.
  const states = await db.query(
    `SELECT s.* FROM text_projection_state s JOIN entities e USING(tenant_id,entity_id)
     WHERE s.tenant_id=$1 AND ${allowed('e')}`,
    permissions(auth),
  );
  for (const state of states.rows) ready(state);
  if (checkRevision)
    await Promise.all(states.rows.map((s) => checkRevision(s.entity_id, Number(s.projected_revision))));
  const args = [...permissions(auth), entityIds, includeLazy];
  async function bootstrap(): Promise<SyncPullResponse> {
    const snapshot: SyncSnapshot = {
      entities: [],
      traits: [],
      edges: [],
      schemas: [],
      lazyTraitsByEntity: {},
    };
    const { rows } = await db.query(
      `SELECT kind,${projection} AS payload FROM graph_sync_records WHERE ${authorized}
     AND ($4::uuid[] IS NULL OR entity_id=ANY($4) OR kind='schema') ORDER BY key`,
      args,
    );
    for (const { kind, payload } of rows) {
      if (kind === 'entity') snapshot.entities.push(payload);
      if (kind === 'trait') snapshot.traits.push(payload);
      if (kind === 'edge') snapshot.edges.push(payload);
      if (kind === 'schema') snapshot.schemas.push(payload);
    }
    const streams = await projections(db, auth, entityIds);
    if (streams.length) snapshot.textStreams = streams;
    snapshot.lazyTraitsByEntity = lazyIndex(snapshot.traits);
    return { ...common, mode: 'snapshot', snapshotSeq: latestSeq, snapshot };
  }
  if (!afterSeq || afterSeq < common.compactionFloorSeq || afterSeq > latestSeq) return bootstrap();
  // Bound the raw page before redaction. nextSeq includes invisible changes,
  // while latestSeq can be arbitrarily far beyond this page.
  const { rows } = await db.query(
    `WITH page AS (
   SELECT * FROM sync_log WHERE tenant_id=$1 AND seq>$6 ORDER BY seq LIMIT $7
 ) SELECT l.seq,l.record_key,l.record_kind,l.op_kind,l.revision,l.refresh_snapshot,
   l.dependency_ids && $2::uuid[] AS excluded,
   ($4::uuid[] IS NULL OR l.entity_id=ANY($4) OR l.record_kind='schema') AS selected,
   ($3 OR NOT l.is_secret) AS readable, l.was_public,
   NOT EXISTS (SELECT 1 FROM android_hidden_entities h WHERE h.tenant_id=l.tenant_id AND h.entity_id=ANY(r.deps))
   AND r.key IS NOT NULL AND ($3 OR NOT r.is_secret) AND NOT (r.deps && $2)
   -- The log captured the dependencies of this exact payload. A resolver
   -- slot can now point elsewhere even though its record key is unchanged.
   AND NOT EXISTS (
     SELECT 1 FROM unnest(l.dependency_ids) dep(id)
     LEFT JOIN entities e ON e.tenant_id=l.tenant_id AND e.entity_id=dep.id
     WHERE NOT ${allowed('e')}
   ) AS visible,
   CASE WHEN NOT $5::boolean AND l.record_kind='trait' AND (l.sync_policy='lazy' OR r.policy='lazy')
     THEN l.payload_jsonb-'data' ELSE l.payload_jsonb END AS payload
   FROM page l LEFT JOIN graph_sync_records r ON r.tenant_id=l.tenant_id AND r.key=l.record_key
   ORDER BY l.seq`,
    [...args, afterSeq, limit],
  );
  if (rows.some((r) => r.record_kind === 'tombstone' && r.refresh_snapshot)) return bootstrap();
  const textIds = rows
    .filter((r) => r.record_kind === 'text_stream' && r.selected && r.visible && r.readable)
    .map((r) => r.record_key.slice(5));
  const streams = new Map(
    textIds.length ? (await projections(db, auth, textIds)).map((s) => [s.entity_id, s]) : [],
  );
  const entries: SyncDeltaEntry[] = [];
  let refreshSnapshot = false;
  for (const row of rows) {
    if (row.excluded) continue;
    const removal = (row.op_kind === 'delete' && row.readable) || (!row.readable && row.was_public);
    if (!row.selected) {
      // A filtered snapshot may include references to an unselected entity.
      // Replace it on removal or restoration without exposing that entity's UUID.
      if (row.record_kind === 'entity' && (removal || (row.refresh_snapshot && row.readable && row.visible)))
        return bootstrap();
      continue;
    }
    const key = { seq: Number(row.seq), recordKey: row.record_key, revision: Number(row.revision) };
    if (row.readable && row.visible && row.op_kind !== 'delete') {
      if (row.record_kind === 'text_stream') {
        const current = streams.get(row.record_key.slice(5));
        if (!current) projectionPending();
        row.payload = current;
        key.revision = current.revision;
      }
      entries.push({ ...key, recordKind: row.record_kind, opKind: row.op_kind, payload: row.payload });
      if (row.refresh_snapshot) refreshSnapshot = true;
    } else if (removal) {
      entries.push({ ...key, recordKind: 'tombstone', opKind: 'delete' });
    }
  }
  return {
    ...common,
    mode: 'delta',
    latestSeq,
    afterSeq,
    nextSeq: Number(rows.at(-1)?.seq ?? latestSeq),
    entries,
    refreshSnapshot,
  };
}
export function requireRead(auth: ActionAuthContext) {
  if (!satisfiesScopes(auth.scopes, ['graph:read'])) throw new ActionForbiddenError();
}
