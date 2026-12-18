import { workspaceVisibility, visibleTrait } from './workspace-visibility.ts';
import type { Client } from 'pg';
import type { TraitActionStore } from '../index.ts';
import { parseScopeKey } from '../scope-key.ts';
import { traitVisibility, traitEntities, protectedData, permissions } from './visibility.ts';
type Traits = TraitActionStore['traits'];
export function traitStore(db: Client): Traits {
  return {
    async current(tenant, { entity_id, trait_name, scope }) {
      return (
        await db.query<{ revision: number; is_secret: boolean }>(
          `SELECT revision::float8 AS revision,is_secret FROM traits
           WHERE tenant_id=$1 AND entity_id=$2 AND trait_name=$3 AND scope_key=$4 FOR UPDATE`,
          [tenant, entity_id, trait_name, scope],
        )
      ).rows[0];
    },
    async active(tenant, name) {
      return (
        await db.query<{ active_version: number; schema: unknown }>(
          `SELECT active_version,schema_jsonb AS schema
           FROM trait_schemas s JOIN trait_schema_versions v USING(tenant_id,trait_name)
           WHERE tenant_id=$1 AND trait_name=$2 AND version=active_version FOR SHARE OF s`,
          [tenant, name],
        )
      ).rows[0];
    },
    async save(tenant, input, version, secret) {
      const scope = parseScopeKey(input.scope)!;
      const { rows } = await db.query(
        `INSERT INTO traits(tenant_id,entity_id,trait_name,scope_kind,scope_key,scope_entity_id,
         schema_version,data_jsonb,is_secret,verified_at,stale_after,source_sensor_id,revision)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
           coalesce((SELECT revision+1 FROM deleted_graph_keys WHERE tenant_id=$1 AND record_key=$2::uuid::text||'/'||$3||'/'||$5),1))
         ON CONFLICT(tenant_id,entity_id,trait_name,scope_key) DO UPDATE SET
         schema_version=excluded.schema_version,data_jsonb=excluded.data_jsonb,is_secret=excluded.is_secret,
         verified_at=excluded.verified_at,stale_after=excluded.stale_after,source_sensor_id=excluded.source_sensor_id,
         revision=traits.revision+1,updated_at=clock_timestamp() RETURNING revision`,
        [
          tenant,
          input.entity_id,
          input.trait_name,
          scope.kind,
          scope.key,
          scope.entityId,
          version,
          JSON.stringify(input.data),
          secret,
          input.verified_at,
          input.stale_after,
          input.source_sensor_id,
        ],
      );
      return Number(rows[0].revision);
    },
    async read(auth, filter) {
      const params: unknown[] = [...permissions(auth), filter.scopes, filter.include_lazy];
      const where = [traitVisibility, visibleTrait, '($4::text[] IS NULL OR t.scope_key=ANY($4))'];
      if (filter.entity_ids) where.push('t.entity_id=ANY($' + params.push(filter.entity_ids) + '::uuid[])');
      if (filter.trait_names)
        where.push('t.trait_name=ANY($' + params.push(filter.trait_names) + '::text[])');
      if (filter.omit_lazy_rows && !filter.include_lazy) where.push("s.sync_policy='eager'");
      if (filter.data_contains !== undefined)
        where.push('t.data_jsonb @> $' + params.push(JSON.stringify(filter.data_contains)) + '::jsonb');
      if (filter.text_query !== undefined)
        where.push('strpos(lower(t.data_jsonb::text),lower($' + params.push(filter.text_query) + '))>0');
      type Stored = Awaited<ReturnType<Traits['read']>>[number];
      type DbRow = Omit<Stored, 'revision' | 'verified_at' | 'stale_after'> & {
        revision: string;
        verified_at: Date | null;
        stale_after: Date | null;
      };
      const { rows } = await db.query<DbRow>(
        `${workspaceVisibility} SELECT t.entity_id,t.trait_name,t.scope_key AS scope,t.schema_version,t.revision,t.is_secret,
         ${protectedData} AS protected_data,
         t.verified_at,t.stale_after,t.source_sensor_id,s.active_version,s.sync_policy,
         CASE WHEN $5::boolean OR s.sync_policy='eager' THEN t.data_jsonb END AS data,
         CASE WHEN $5 OR s.sync_policy='eager' THEN v.schema_jsonb END AS schema
         FROM traits t ${traitEntities}
         JOIN trait_schemas s ON s.tenant_id=t.tenant_id AND s.trait_name=t.trait_name
         JOIN trait_schema_versions v ON v.tenant_id=s.tenant_id AND v.trait_name=s.trait_name AND v.version=s.active_version
         WHERE ${where.join(' AND ')}
         ORDER BY t.entity_id,array_position($4,t.scope_key),t.trait_name COLLATE "C",t.scope_key COLLATE "C"
         LIMIT $${params.push(filter.limit)}`,
        params,
      );
      return rows.map((r) => ({
        ...r,
        revision: Number(r.revision),
        verified_at: r.verified_at?.toISOString() ?? null,
        stale_after: r.stale_after?.toISOString() ?? null,
      }));
    },
  };
}
