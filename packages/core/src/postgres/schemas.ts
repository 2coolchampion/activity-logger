import { workspaceVisibility, visibleTrait } from './workspace-visibility.ts';
import { traitVisibility, traitEntities, protectedData, permissions } from './visibility.ts';
import type { Client } from 'pg';
import { ActionConflictError, recordKey, satisfiesScopes, ActionValidationError, type SchemaActionStore } from '../index.ts';
type Schemas = SchemaActionStore['schemas'];
type Listed = Awaited<ReturnType<Schemas['list']>>[number];
export function schemaStore(db: Client, registeringAndroid = false): Schemas {
  return {
    // Replay only needs current visibility. Never put payloads in schema receipts.
    async candidates(auth, name, includeData) {
      const { rows } = await db.query(
        `${workspaceVisibility} SELECT t.entity_id,t.scope_key AS scope,t.schema_version,
         ${protectedData} AS is_secret,CASE WHEN $5::boolean THEN t.data_jsonb END AS data
         FROM traits t ${traitEntities} WHERE ${traitVisibility} AND ${visibleTrait} AND t.trait_name=$4
         ORDER BY t.entity_id,t.scope_key LIMIT 501`,
        [...permissions(auth), name, includeData],
      );
      return rows;
    },
    async list(tenant, { trait_name, include_history, include_audit }) {
      const { rows } = await db.query<Omit<Listed, 'updated_at'> & { updated_at: Date }>(
        `SELECT s.trait_name,s.active_version,s.sync_policy,v.schema_jsonb AS schema,v.description,
         s.updated_at,s.updated_by_actor_id,s.updated_by_connection_id
         FROM trait_schemas s JOIN trait_schema_versions v USING(tenant_id,trait_name)
         WHERE s.tenant_id=$1 AND v.version=s.active_version AND ($2::text IS NULL OR s.trait_name=$2)
         ORDER BY s.trait_name COLLATE "C"`,
        [tenant, trait_name],
      );
      const result: Listed[] = [];
      for (const row of rows) {
        const item: Listed = { ...row, updated_at: row.updated_at.toISOString() };
        const params = [tenant, row.trait_name];
        if (include_history)
          item.versions = (
            await db.query(
              `SELECT version,schema_jsonb AS schema,sync_policy,description,
               actor_id,connection_id,client_name,connection_label,created_at FROM trait_schema_versions
               WHERE tenant_id=$1 AND trait_name=$2 ORDER BY version`,
              params,
            )
          ).rows.map((v) => ({ ...v, created_at: v.created_at.toISOString() }));
        if (include_audit)
          item.audit = (
            await db.query(
              `SELECT audit_id,event_type,from_version,to_version,reason,
               actor_id,connection_id,client_name,connection_label,created_at FROM trait_schema_audit
               WHERE tenant_id=$1 AND trait_name=$2 ORDER BY created_at,audit_id`,
              params,
            )
          ).rows.map((v) => ({ ...v, created_at: v.created_at.toISOString() }));
        result.push(item);
      }
      return result;
    },
    async change({ tenantId, actorId, connection, scopes }, input) {
      const key = [tenantId, input.trait_name];
      const author = [actorId, connection.id, connection.clientName, connection.label];
      // Serialize even the first publication. Trait writes hold FOR SHARE on the active pointer.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', key);
      if (
        !registeringAndroid &&
        ['#text-note', '#android-note-meta'].includes(input.trait_name) &&
        (await db.query('SELECT 1 FROM android_journal_authority WHERE tenant_id=$1 LIMIT 1', [tenantId]))
          .rowCount
      )
        throw new ActionConflictError('Schema managed by the Android journal.');
      const previous = (
        await db.query(
          'SELECT active_version FROM trait_schemas WHERE tenant_id=$1 AND trait_name=$2 FOR UPDATE',
          key,
        )
      ).rows[0]?.active_version;
      if ('base_version' in input && input.base_version !== undefined && input.base_version !== (previous ?? 0)) {
        const record = recordKey(input);
        const serverSnapshot = previous && satisfiesScopes(scopes, ['graph:read'])
          ? (await db.query('SELECT payload FROM graph_sync_records WHERE tenant_id=$1 AND key=$2', [tenantId, record])).rows[0]?.payload
          : null;
        throw new ActionConflictError('The active schema version has changed.', {
          entityId: '',
          recordKey: record,
          expectedBaseRevision: input.base_version,
          currentRevision: previous ?? 0,
          serverSnapshot: serverSnapshot ?? null,
        });
      }
      const version =
        'target_version' in input
          ? input.target_version
          : (
              await db.query(
                `INSERT INTO trait_schema_versions(tenant_id,trait_name,version,schema_jsonb,sync_policy,description,actor_id,connection_id,client_name,connection_label)
                 SELECT $1,$2,coalesce(max(version),0)+1,$3,$4,$5,$6,$7,$8,$9
                 FROM trait_schema_versions WHERE tenant_id=$1 AND trait_name=$2 RETURNING version`,
                [...key, JSON.stringify(input.schema), input.sync_policy, input.description, ...author],
              )
            ).rows[0].version;
      const changed = await db.query(
        `INSERT INTO trait_schemas(tenant_id,trait_name,active_version,sync_policy,updated_by_actor_id,updated_by_connection_id)
         SELECT tenant_id,trait_name,version,sync_policy,$4,$5 FROM trait_schema_versions WHERE tenant_id=$1 AND trait_name=$2 AND version=$3
         ON CONFLICT(tenant_id,trait_name) DO UPDATE SET active_version=excluded.active_version,sync_policy=excluded.sync_policy,
         updated_by_actor_id=$4,updated_by_connection_id=$5,updated_at=clock_timestamp() RETURNING active_version`,
        [...key, version, actorId, connection.id],
      );
      if (!changed.rowCount) throw new ActionValidationError();
      await db.query(
        `INSERT INTO trait_schema_audit(tenant_id,trait_name,event_type,from_version,to_version,actor_id,connection_id,client_name,connection_label,reason,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp())`,
        [
          ...key,
          'target_version' in input ? 'rollback' : 'apply',
          previous,
          version,
          ...author,
          input.reason,
        ],
      );
      return (await this.list(tenantId, { trait_name: input.trait_name }))[0]!;
    },
  };
}
