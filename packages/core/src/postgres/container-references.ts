import type { Client } from 'pg';
import {
  ActionConflictError,
  ActionNotFoundError,
  canonicalJson,
  sha256Hex,
  type ActionAuthContext,
  type ContainerReference,
} from '../index.ts';
import { allowed, permissions } from './visibility.ts';

export function audience(auth: ActionAuthContext, streamer: boolean) {
  return streamer ? { ...auth, scopes: auth.scopes.filter((s) => s !== 'graph:read-secret') } : auth;
}

// A public Span can still be anchored in an excluded or private parent.
export function readable(alias: string) {
  return `(${allowed(alias)} AND NOT EXISTS (
 SELECT FROM entity_text_spans anchor JOIN entities parent USING(tenant_id,entity_id)
 WHERE anchor.tenant_id=${alias}.tenant_id AND anchor.span_entity_id=${alias}.entity_id
 AND (NOT ${allowed('parent')} OR (anchor.is_secret AND NOT $3))))`;
}
export async function endpoint(db: Client, auth: ActionAuthContext, id: string, lock = false) {
  const { rows } = await db.query<{
    entity_id: string;
    revision: number;
    is_secret: boolean;
    projected_revision: string | null;
  }>(
    `SELECT e.entity_id,e.revision::float8 revision,e.is_secret,s.projected_revision
 FROM entities e LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
 WHERE e.tenant_id=$1 AND e.entity_id=$4 AND ${readable('e')} ${lock ? 'FOR UPDATE OF e' : ''}`,
    [...permissions(auth), id],
  );
  return rows[0];
}
type Owned = {
  entity_id: string;
  revision: string;
  is_secret: boolean;
  visible: boolean;
  span_id: string | null;
  edge_ids: string[];
  projected_revision: string | null;
};
type Reference = ContainerReference & { visible: boolean; revision: string };
export function publicReference({
  consumer_id,
  target_id,
  relation_type,
  scope,
  edge_id,
  slot_key,
  is_secret,
}: Reference): ContainerReference {
  return { consumer_id, target_id, relation_type, scope, edge_id, slot_key, is_secret };
}
export async function references(
  db: Client,
  auth: ActionAuthContext,
  id: string,
  includeOwned: boolean,
  lock = false,
) {
  const args = [...permissions(auth), id];
  const owned = includeOwned
    ? (
        await db.query<Owned>(
          `WITH ownership AS (
 SELECT span_entity_id AS target_id,span_id,is_secret,NULL::text edge FROM entity_text_spans WHERE tenant_id=$1 AND entity_id=$4
 UNION ALL
 SELECT target_id,NULL,is_secret,edge_id::text||'/'||revision FROM edges WHERE tenant_id=$1 AND source_id=$4 AND relation_type='contains_span'
 ), items AS (SELECT target_id,min(span_id) span_id,bool_or(is_secret) secret,array_agg(edge ORDER BY edge) edge_ids FROM ownership GROUP BY target_id)
 SELECT e.entity_id,e.revision,e.is_secret OR i.secret is_secret,i.span_id,i.edge_ids,s.projected_revision,
 ${readable('e')} AND ($3 OR NOT i.secret) visible
 FROM items i JOIN entities e ON e.tenant_id=$1 AND e.entity_id=i.target_id
 LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
 WHERE e.deleted_at IS NULL AND e.entity_id<>$4 ORDER BY e.entity_id ${lock ? 'FOR UPDATE OF e' : ''}`,
          args,
        )
      ).rows
    : [];
  const targets = [id, ...owned.map((o) => o.entity_id)];
  // Filter by target inside each branch to use edges_reverse_lookup and slots_by_target.
  const { rows: refs } = await db.query<Reference>(
    `WITH incoming AS (
 SELECT source_id consumer_id,target_id,relation_type,scope_id AS scope,scope_entity_id,edge_id,NULL::text slot_key,is_secret,revision
 FROM edges WHERE tenant_id=$1 AND target_id=ANY($5::uuid[]) AND source_id<>$4 ${lock ? 'FOR UPDATE' : ''}
 ), slots AS (
 SELECT container_id,target_entity_id,'resolver_slot',scope_id,scope_entity_id,NULL::uuid,slot_key,is_secret,revision
 FROM resolver_slots WHERE tenant_id=$1 AND target_entity_id=ANY($5::uuid[]) AND container_id<>$4 ${lock ? 'FOR UPDATE' : ''}
 )
 SELECT r.consumer_id,r.target_id,r.relation_type,r.scope,r.edge_id,r.slot_key,r.revision,
 (r.is_secret OR e.is_secret OR t.is_secret OR coalesce(c.is_secret,false)) AS is_secret,
 (${readable('e')} AND ${readable('t')} AND ($3 OR NOT r.is_secret) AND (r.scope_entity_id IS NULL OR ${readable('c')})) visible
 FROM (SELECT * FROM incoming UNION ALL SELECT * FROM slots) r
 JOIN entities e ON e.tenant_id=$1 AND e.entity_id=r.consumer_id
 JOIN entities t ON t.tenant_id=$1 AND t.entity_id=r.target_id
 LEFT JOIN entities c ON c.tenant_id=$1 AND c.entity_id=r.scope_entity_id
 WHERE e.deleted_at IS NULL
 ORDER BY r.target_id,r.consumer_id,r.edge_id,r.slot_key COLLATE "C",r.scope COLLATE "C"`,
    [...args, targets],
  );
  const hidden = new Set(owned.filter((o) => !o.visible).map((o) => o.entity_id));
  for (const ref of refs) if (hidden.has(ref.target_id)) ref.visible = false;
  return { owned, refs };
}
export const inclusion = (r: { relation_type: string }) =>
  r.relation_type === 'transcludes' || r.relation_type === 'includes';
export async function checkArchive(db: Client, auth: ActionAuthContext, id: string) {
  const { refs } = await references(db, auth, id, true);
  const blocking = refs.filter((r) => r.target_id !== id || inclusion(r));
  if (blocking.some((r) => !r.visible)) throw new ActionNotFoundError();
  if (blocking.length)
    throw new ActionConflictError(
      'Deletion Impact Check required before retiring a Container with external references.',
    );
}

export async function inspect(db: Client, auth: ActionAuthContext, id: string, lock = false) {
  const parent = await endpoint(db, auth, id, lock);
  if (!parent) return;
  const { owned, refs } = await references(db, auth, id, true, lock);
  const visible = refs.filter((r) => r.visible).map(publicReference);
  const impacted_items = owned
    .filter((o) => o.visible)
    .map(({ entity_id, is_secret }) => ({
      entity_id,
      is_secret,
      consumers: visible.filter((r) => r.target_id === entity_id),
    }))
    .filter((item) => item.consumers.length);
  const direct_consumers = visible.filter((r) => r.target_id === id && inclusion(r));
  // Visibility affects only the report. Identical graph revisions produce
  // the same digest across transports, Streamer Mode and policy partitions.
  const token = await sha256Hex(
    canonicalJson({
      parent,
      owned: owned.map(({ visible, ...item }) => item),
      refs: refs.map(({ visible, ...ref }) => ref),
    }),
  );
  return { parent, owned, refs, token, report: { impacted_items, direct_consumers } };
}
