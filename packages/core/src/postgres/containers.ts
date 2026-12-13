import type { Client } from 'pg';
import {
  canReadSecrets,
  resolveCanonical,
  resolveContainerPath,
  type ActionAuthContext,
  type ContainerActionStore,
  type ContainerResolution,
} from '../index.ts';
import { lockVisible, requireSecret } from '../actions/shared.ts';
import type { PostgresActionStore } from './index.ts';
import { lockSequence, type SyncWriter } from './sync-write.ts';
import { allowed, permissions } from './visibility.ts';
import {
  audience,
  endpoint,
  inspect,
  publicReference,
  readable,
  references,
} from './container-references.ts';
import { preview } from './container-text.ts';
import { forkEntity, retireContainer } from './container-mutations.ts';

type Link = {
  source_id: string;
  target_id: string;
  edge_id: string;
  is_secret: boolean;
  visible: boolean;
  scope: string;
};
async function traversal(db: Client, auth: ActionAuthContext, root: string) {
  const { rows } = await db.query<Link>(
    `WITH RECURSIVE reachable(id) AS (
 SELECT $4::uuid UNION
 SELECT l.target_id FROM reachable r JOIN edges l ON l.source_id=r.id AND l.tenant_id=$1
 JOIN entities t ON t.tenant_id=l.tenant_id AND t.entity_id=l.target_id AND t.deleted_at IS NULL
 WHERE l.relation_type IN ('includes','transcludes'))
 SELECT l.source_id,l.target_id,l.edge_id,l.scope_id AS scope,l.is_secret OR e.is_secret OR t.is_secret OR coalesce(c.is_secret,false) is_secret,
 (${readable('e')} AND ${readable('t')} AND ($3 OR NOT l.is_secret) AND (l.scope_entity_id IS NULL OR ${readable('c')})) visible
 FROM reachable r JOIN edges l ON l.source_id=r.id AND l.tenant_id=$1
 JOIN entities e ON e.tenant_id=l.tenant_id AND e.entity_id=l.source_id
 JOIN entities t ON t.tenant_id=l.tenant_id AND t.entity_id=l.target_id
 LEFT JOIN entities c ON c.tenant_id=l.tenant_id AND c.entity_id=l.scope_entity_id
 WHERE l.relation_type IN ('includes','transcludes') AND t.deleted_at IS NULL
 ORDER BY l.sort_order,l.edge_id`,
    [...permissions(auth), root],
  );
  const graph = new Map<string, string[]>(),
    all = new Map<string, string[]>();
  for (const r of rows) {
    for (const map of r.visible ? [all, graph] : [all]) {
      const targets = map.get(r.source_id) ?? [];
      targets.push(r.target_id);
      map.set(r.source_id, targets);
    }
  }
  const protectedSources = new Set(rows.filter((r) => r.visible && r.is_secret).map((r) => r.source_id));
  function protectedPath(path: string[]) {
    return path.slice(0, -1).some((id) => protectedSources.has(id));
  }
  return { graph, all, rows, protectedPath };
}

export function containerStore(
  db: Client,
  writer: SyncWriter,
  store: PostgresActionStore,
): ContainerActionStore {
  // Keep policy, graph and text reads coherent across multiple statements.
  async function read(auth: ActionAuthContext, streamer: boolean) {
    await db.query('SELECT last_seq FROM tenant_sync_state WHERE tenant_id=$1 FOR SHARE', [auth.tenantId]);
    return audience(auth, streamer);
  }
  return {
    async transclude(auth, input) {
      await lockSequence(db, auth.tenantId);
      const { consumer_id, target_id, scope, operation_id } = input;
      const missing = { status: 'not_found' as const, consumer_id, target_id };
      if (
        !(await lockVisible(auth, store, scope, consumer_id, target_id)) ||
        !(await endpoint(db, auth, consumer_id)) ||
        !(await endpoint(db, auth, target_id))
      )
        return missing;
      const { all, graph, protectedPath } = await traversal(db, auth, target_id);
      const resolve = (map: Map<string, string[]>) => {
        const candidate = new Map(map);
        candidate.set(consumer_id, [target_id]);
        return resolveContainerPath(consumer_id, candidate);
      };
      const visible = resolve(graph),
        actual = resolve(all);
      if (!visible.ok)
        return { status: 'cycle_detected', consumer_id, target_id, cycle_path: visible.cyclePath };
      if (!actual.ok || visible.entityId !== actual.entityId) return missing;
      const canonical_entity_id = actual.entityId;
      const key = {
        source_id: consumer_id,
        target_id: canonical_entity_id,
        scope,
        relation_type: 'transcludes',
      };
      const current = await store.edges.current(auth, key);
      if (current?.is_secret && !canReadSecrets(auth.scopes)) return missing;
      requireSecret(auth, input.is_secret);
      const secretPath = protectedPath(actual.path.slice(1));
      const is_secret = secretPath || (input.is_secret ?? current?.is_secret ?? false);
      await writer.prepare(auth, key, false);
      const saved = await store.edges.save(auth.tenantId, { ...input, ...key }, is_secret);
      await writer.append(auth, operation_id, { actionName: 'edge_upsert', response: key });
      return {
        status: 'transcluded',
        consumer_id,
        target_id,
        scope,
        canonical_entity_id,
        is_secret,
        revision: saved.revision,
        edge_id: saved.edge_id!,
      };
    },
    async resolve(caller, { container_id, streamer_mode }) {
      const auth = await read(caller, streamer_mode);
      if (!(await endpoint(db, auth, container_id))) return { status: 'not_found', container_id };
      const { graph, all, rows, protectedPath } = await traversal(db, auth, container_id);
      const result = resolveCanonical(container_id, graph);
      const transclusions: Extract<ContainerResolution, { status: 'resolved' }>['transclusions'] = [];
      for (const edge of rows) {
        if (edge.source_id !== container_id || !edge.visible) continue;
        const visible = resolveCanonical(edge.target_id, graph),
          actual = resolveContainerPath(edge.target_id, all);
        if (!visible.ok || !actual.ok || visible.entityId !== actual.entityId) continue;
        const target = await endpoint(db, auth, actual.entityId);
        if (!target) continue;
        transclusions.push({
          edge_id: edge.edge_id,
          via_entity_id: edge.target_id,
          canonical_entity_id: actual.entityId,
          is_transclusion: true,
          is_secret: edge.is_secret || target.is_secret || protectedPath(actual.path),
          invalidated: false,
          ...(await preview(db, auth, target.entity_id)),
        });
      }
      const invalidations = await db.query<{
        target_entity_id: string;
        reason: 'container_retired' | 'invalidate_everywhere';
        is_secret: boolean;
        edges: string[];
      }>(
        `SELECT i.target_entity_id,i.reason,i.is_secret,ARRAY(
   SELECT l.edge_id FROM edges l
   WHERE l.tenant_id=i.tenant_id AND l.source_id=i.consumer_entity_id
   AND l.target_id=i.target_entity_id AND l.relation_type IN ('transcludes','includes')
   AND ($3 OR NOT l.is_secret) ORDER BY l.sort_order,l.edge_id
 ) AS edges FROM consumer_invalidations i
 WHERE i.tenant_id=$1 AND i.consumer_entity_id=$4 AND ($3 OR NOT i.is_secret)
 AND NOT(i.target_entity_id=ANY($2::uuid[]) OR i.source_container_id=ANY($2))
 AND NOT EXISTS (SELECT FROM entities c WHERE c.tenant_id=i.tenant_id
 AND c.entity_id=ANY(i.scope_entity_ids) AND NOT ${allowed('c')})
 ORDER BY i.target_entity_id`,
        [...permissions(auth), container_id],
      );
      for (const row of invalidations.rows) {
        for (const edge_id of row.edges)
          transclusions.push({
            edge_id,
            via_entity_id: row.target_entity_id,
            canonical_entity_id: row.target_entity_id,
            is_transclusion: true,
            is_secret: row.is_secret,
            invalidated: true,
            plain_text: '',
            spans: [],
            redacted: true,
          });
      }
      return {
        status: 'resolved',
        container_id,
        transclusions,
        invalidations: invalidations.rows.map(({ target_entity_id, is_secret, reason }) => ({
          target_entity_id,
          is_secret,
          reason,
        })),
        ...(!result.ok && { cycle_path: result.cyclePath }),
      };
    },
    async backlinks(caller, { entity_id, streamer_mode, include_owned_spans }) {
      const auth = await read(caller, streamer_mode);
      if (!(await endpoint(db, auth, entity_id))) return { status: 'not_found', entity_id };
      const { refs } = await references(db, auth, entity_id, include_owned_spans);
      return { status: 'found', entity_id, backlinks: refs.filter((r) => r.visible).map(publicReference) };
    },
    async impact(caller, { container_id, streamer_mode }) {
      const data = await inspect(db, await read(caller, streamer_mode), container_id);
      if (!data) return { status: 'not_found', container_id };
      return {
        status: 'inspected',
        container_id,
        impact_token: data.token,
        base_revision: data.parent.revision,
        ...data.report,
      };
    },
    fork: (auth, input) => forkEntity(db, writer, store, auth, input),
    retire: (auth, input) => retireContainer(db, writer, store, auth, input),
  };
}
