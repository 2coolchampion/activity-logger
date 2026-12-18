import { workspaceVisibility, visibleEdge } from './workspace-visibility.ts';
import type { Client } from 'pg';
import {
  ActionConflictError,
  ActionNotFoundError,
  canonicalJson,
  canReadSecrets,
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
  span_id: string;
  edge_id: string | null;
  edge_revision: string | null;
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
          `SELECT e.entity_id,e.revision,e.is_secret OR a.is_secret OR coalesce(l.is_secret,false) is_secret,
 a.span_id,l.edge_id,l.revision edge_revision,s.projected_revision,
 ${readable('e')} AND ($3 OR NOT (a.is_secret OR coalesce(l.is_secret,false))) visible
 FROM entity_text_spans a
 JOIN entities e ON e.tenant_id=a.tenant_id AND e.entity_id=a.span_entity_id
 LEFT JOIN edges l ON l.tenant_id=a.tenant_id AND l.edge_id=a.edge_id AND l.source_id=a.entity_id
   AND l.target_id=a.span_entity_id AND l.relation_type='contains_span' AND l.scope_id='global'
 LEFT JOIN entity_text_streams s ON s.tenant_id=e.tenant_id AND s.entity_id=e.entity_id
 WHERE a.tenant_id=$1 AND a.entity_id=$4 AND e.deleted_at IS NULL AND e.entity_id<>$4
 ORDER BY e.entity_id,a.span_id ${lock ? 'FOR UPDATE OF e' : ''}`,
          args,
        )
      ).rows
    : [];
  const targets = [id, ...owned.map((o) => o.entity_id)];
  // Filter by target inside each branch to use edges_reverse_lookup and slots_by_target.
  const { rows: refs } = await db.query<Reference>(
    `${workspaceVisibility}, incoming AS (
 SELECT source_id consumer_id,target_id,relation_type,scope_id AS scope,scope_entity_id,edge_id,NULL::text slot_key,is_secret,revision,
 (${visibleEdge}) AS permitted_link
 FROM edges l WHERE tenant_id=$1 AND target_id=ANY($5::uuid[]) AND source_id<>$4 ${lock ? 'FOR UPDATE' : ''}
 ), slots AS (
 SELECT container_id,target_entity_id,'resolver_slot',scope_id,scope_entity_id,NULL::uuid,slot_key,is_secret,revision,true AS permitted_link
 FROM resolver_slots WHERE tenant_id=$1 AND target_entity_id=ANY($5::uuid[]) AND container_id<>$4 ${lock ? 'FOR UPDATE' : ''}
 )
 SELECT r.consumer_id,r.target_id,r.relation_type,r.scope,r.edge_id,r.slot_key,r.revision,
 (r.is_secret OR e.is_secret OR t.is_secret OR coalesce(c.is_secret,false)) AS is_secret,
 (r.permitted_link AND ${readable('e')} AND ${readable('t')} AND ($3 OR NOT r.is_secret) AND (r.scope_entity_id IS NULL OR ${readable('c')})) visible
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
export async function checkArchive(db: Client, auth: ActionAuthContext, id: string) {
  const { owned, refs } = await references(db, auth, id, true);
  // Archiving an individual marker keeps its owner's redaction in place.
  const blocking = refs.filter((r) => r.relation_type !== 'contains_span');
  if (owned.some((o) => !o.visible) || blocking.some((r) => !r.visible)) throw new ActionNotFoundError();
  const dependencies = await db.query(
    `SELECT 1 FROM entity_text_streams WHERE tenant_id=$1 AND entity_id=$2
     UNION ALL SELECT 1 FROM edges WHERE tenant_id=$1 AND source_id=$2 AND relation_type='contains_span'
     LIMIT 1`,
    [auth.tenantId, id],
  );
  if (owned.length || blocking.length || dependencies.rowCount)
    throw new ActionConflictError(
      'Deletion Impact Check required before retiring a Container with text or dependencies.',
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
  const direct_consumers = visible.filter((r) => r.target_id === id);
  const report = { impacted_items, direct_consumers };
  const complete = canReadSecrets(auth.scopes) && auth.scopes.includes('graph:write') &&
    !auth.excludedEntityIds.length && owned.every((o) => o.visible) && refs.every((r) => r.visible);
  // A preview digest must never become a confirmation, even for an empty graph.
  // Stream revisions can advance solely because a hidden marker changed.
  const digest = complete
    ? { purpose: 'retire', parent, owned, refs }
    : {
        purpose: 'preview',
        id,
        revision: parent.revision,
        owned: owned.filter((o) => o.visible).map((o) => [o.entity_id, o.revision, o.is_secret]),
        references: refs.filter((r) => r.visible),
      };
  const token = await sha256Hex(canonicalJson(digest));
  return { parent, owned, refs, token, report, complete };
}
