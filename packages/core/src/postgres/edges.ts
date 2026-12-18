import { workspaceVisibility, visibleEdge } from './workspace-visibility.ts';
import type { Client } from 'pg';
import type { EdgeActionStore } from '../index.ts';
import { parseScopeKey } from '../scope-key.ts';
import { allowed, permissions } from './visibility.ts';

export function edgeStore(db: Client): EdgeActionStore['edges'] {
  return {
    async current(auth, key) {
      // A slot can be redirected. Check its old target even when the caller supplies a new one.
      const result =
        'source_id' in key
          ? await db.query(
              `SELECT revision::float8 AS revision,is_secret,true AS target_visible FROM edges
               WHERE tenant_id=$1 AND source_id=$2 AND target_id=$3 AND relation_type=$4 AND scope_id=$5 FOR UPDATE`,
              [auth.tenantId, key.source_id, key.target_id, key.relation_type, key.scope],
            )
          : await db.query(
              `SELECT s.revision::float8 AS revision,s.is_secret,(s.target_entity_id IS NULL OR ${allowed('t')}) AS target_visible
               FROM resolver_slots s LEFT JOIN entities t ON t.tenant_id=s.tenant_id AND t.entity_id=s.target_entity_id
               WHERE s.tenant_id=$1 AND s.container_id=$4 AND s.slot_key=$5 AND s.scope_id=$6 FOR UPDATE OF s`,
              [...permissions(auth), key.container_id, key.slot_key, key.scope],
            );
      return result.rows[0];
    },
    async save(tenant, input, secret) {
      const args = [tenant, input.scope, parseScopeKey(input.scope)!.entityId, input.sort_order, secret];
      if ('source_id' in input) {
        const { rows } = await db.query(
          `INSERT INTO edges(tenant_id,scope_id,scope_entity_id,sort_order,is_secret,source_id,target_id,relation_type,props_jsonb,revision)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,
           coalesce((SELECT revision+1 FROM deleted_graph_keys WHERE tenant_id=$1 AND record_key=$6::uuid::text||'/'||$7::uuid::text||'/'||$8||'/'||$2),1))
           ON CONFLICT(tenant_id,source_id,target_id,relation_type,scope_id) DO UPDATE SET
           sort_order=excluded.sort_order,is_secret=excluded.is_secret,props_jsonb=excluded.props_jsonb,revision=edges.revision+1,updated_at=clock_timestamp()
           RETURNING revision,edge_id`,
          [...args, input.source_id, input.target_id, input.relation_type, JSON.stringify(input.props)],
        );
        return { revision: Number(rows[0].revision), edge_id: rows[0].edge_id };
      }
      const { rows } = await db.query(
        `INSERT INTO resolver_slots(tenant_id,scope_id,scope_entity_id,sort_order,is_secret,container_id,slot_key,target_entity_id,query_spec_jsonb,fallback_text)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT(tenant_id,container_id,slot_key,scope_id) DO UPDATE SET
         sort_order=excluded.sort_order,is_secret=excluded.is_secret,target_entity_id=excluded.target_entity_id,
         query_spec_jsonb=excluded.query_spec_jsonb,fallback_text=excluded.fallback_text,revision=resolver_slots.revision+1,updated_at=clock_timestamp()
         RETURNING revision`,
        [
          ...args,
          input.container_id,
          input.slot_key,
          input.target_entity_id,
          JSON.stringify(input.query_spec),
          input.fallback_text,
        ],
      );
      return { revision: Number(rows[0].revision) };
    },
    async links(auth, ids, scopes, direction, relations, skip = [], limit) {
      const outgoing = 'l.source_id=ANY($4::uuid[])';
      const incoming = 'l.target_id=ANY($4::uuid[])';
      const lookup =
        direction === 'both'
          ? `(${outgoing} OR ${incoming})`
          : direction === 'outgoing'
            ? outgoing
            : incoming;
      const { rows } = await db.query(
        `${workspaceVisibility} SELECT l.edge_id,l.source_id,l.target_id,l.scope_id AS scope,l.relation_type,
         l.sort_order,l.props_jsonb AS props,l.is_secret,l.revision::float8 AS revision
         FROM edges l JOIN entities e ON e.tenant_id=l.tenant_id AND e.entity_id=l.source_id
         JOIN entities t ON t.tenant_id=l.tenant_id AND t.entity_id=l.target_id
         LEFT JOIN entities c ON c.tenant_id=l.tenant_id AND c.entity_id=l.scope_entity_id
         WHERE l.tenant_id=$1 AND ${lookup} AND ${visibleEdge} AND ${allowed('e')} AND ${allowed('t')}
         AND ($3 OR NOT l.is_secret) AND (l.scope_entity_id IS NULL OR ${allowed('c')})
         AND l.scope_id=ANY($5::text[]) AND ($6::text[] IS NULL OR l.relation_type=ANY($6))
         AND NOT (l.edge_id=ANY($7::uuid[])) ORDER BY l.sort_order,l.target_id,l.edge_id LIMIT $8`,
        [...permissions(auth), ids, scopes, relations, skip, limit],
      );
      return rows;
    },
    async slots(auth, ids, scopes) {
      const { rows } = await db.query(
        `SELECT s.container_id,s.slot_key,s.scope_id AS scope,s.target_entity_id,s.query_spec_jsonb AS query_spec,
         s.fallback_text,s.sort_order,s.is_secret,s.revision::float8 AS revision FROM resolver_slots s
         JOIN entities e ON e.tenant_id=s.tenant_id AND e.entity_id=s.container_id
         LEFT JOIN entities t ON t.tenant_id=s.tenant_id AND t.entity_id=s.target_entity_id
         LEFT JOIN entities c ON c.tenant_id=s.tenant_id AND c.entity_id=s.scope_entity_id
         WHERE s.tenant_id=$1 AND s.container_id=ANY($4::uuid[]) AND s.scope_id=ANY($5::text[])
         AND ${allowed('e')} AND ($3 OR NOT s.is_secret) AND (s.target_entity_id IS NULL OR ${allowed('t')})
         AND (s.scope_entity_id IS NULL OR ${allowed('c')}) ORDER BY s.sort_order,s.slot_key COLLATE "C",s.scope_id COLLATE "C"`,
        [...permissions(auth), ids, scopes],
      );
      return rows;
    },
  };
}
