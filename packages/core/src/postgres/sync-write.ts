import type { Client } from 'pg';
import {
  ActionConflictError,
  ActionNotFoundError,
  canReadSecrets,
  satisfiesScopes,
  recordKey,
  type ActionAuthContext,
  type Operation,
} from '../index.ts';

interface RecordRow {
  entity_id: string | null;
  key: string;
  kind: string;
  revision: string;
  policy: string;
  is_secret: boolean;
  deps: string[];
  payload: Record<string, unknown>;
}
function identity(input: Record<string, unknown>) {
  return recordKey(
    Object.fromEntries(
      Object.entries(input).map(([k, v]) => [
        k,
        k.endsWith('_id') && typeof v === 'string' ? v.toLowerCase() : v,
      ]),
    ),
  );
}
export async function lockSequence(db: Client, tenant: string) {
  await db.query('INSERT INTO tenant_sync_state(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING', [tenant]);
  await db.query('SELECT last_seq FROM tenant_sync_state WHERE tenant_id=$1 FOR UPDATE', [tenant]);
}
export class SyncWriter {
  private readonly db: Client;
  private previous?: RecordRow;
  seq?: number;
  constructor(db: Client) {
    this.db = db;
  }

  private async lookup(tenant: string, key: string) {
    return (
      await this.db.query<RecordRow>('SELECT * FROM graph_sync_records WHERE tenant_id=$1 AND key=$2', [
        tenant,
        key,
      ])
    ).rows[0];
  }

  async prepare(auth: ActionAuthContext, input: Record<string, unknown>, strict: boolean) {
    // Serialize before taking any endpoint locks. The counter and receipt
    // become visible together only when the surrounding transaction commits.
    await lockSequence(this.db, auth.tenantId);
    const key = identity(input);
    const row = (this.previous = key ? await this.lookup(auth.tenantId, key) : undefined);
    if (!strict) return;
    if (
      row &&
      ((row.is_secret && !canReadSecrets(auth.scopes)) ||
        auth.excludedEntityIds.some((id) => row.deps.includes(id.toLowerCase())))
    )
      throw new ActionNotFoundError();
    const base = Number(input.base_revision);
    // A missing and a protected record must be indistinguishable.
    if (!row && base !== 0) throw new ActionNotFoundError();
    if (row && base !== Number(row.revision)) {
      throw new ActionConflictError('The server revision has changed.', {
        entityId: row.entity_id ?? '',
        recordKey: key,
        expectedBaseRevision: base,
        currentRevision: Number(row.revision),
        serverSnapshot: satisfiesScopes(auth.scopes, ['graph:read']) ? row.payload : null,
      });
    }
  }

  async remove(tenant: string, name: string, input: Record<string, unknown>) {
    const row = this.previous;
    if (!row) throw new ActionNotFoundError();
    const result =
      name === 'entity_delete'
        ? await this.db.query(
            'UPDATE entities SET deleted_at=now(),revision=revision+1 WHERE tenant_id=$1 AND entity_id=$2 AND revision=$3',
            [tenant, row.entity_id, row.revision],
          )
        : name === 'trait_delete'
          ? await this.db.query(
              'DELETE FROM traits WHERE tenant_id=$1 AND entity_id=$2 AND revision=$3 AND trait_name=$4 AND scope_key=$5',
              [tenant, row.entity_id, row.revision, input.trait_name, input.scope],
            )
          : await this.db.query('DELETE FROM edges WHERE tenant_id=$1 AND edge_id=$2 AND revision=$3', [
              tenant,
              row.payload.edge_id,
              row.revision,
            ]);
    if (result.rowCount !== 1) throw new ActionNotFoundError();
    const revision = Number(row.revision) + 1;
    await this.db.query(
      `INSERT INTO deleted_graph_keys VALUES($1,$2,$3)
    ON CONFLICT(tenant_id,record_key) DO UPDATE SET revision=excluded.revision`,
      [tenant, row.key, revision],
    );
    return { revision, meta: { entityIds: row.deps, sawSecret: row.is_secret } };
  }

  async append(auth: ActionAuthContext, id: string, { actionName, response }: Operation) {
    if (response.status === 'not_found' || response.status === 'conflict') return;
    const deleted = response.status === 'deleted';
    const old = this.previous;
    const row = deleted ? old : await this.lookup(auth.tenantId, identity(response));
    if (!row) throw new Error('Missing mutated graph record');
    const op = deleted ? 'delete' : row.kind === 'schema' ? actionName : 'upsert';
    const refresh =
      !!old &&
      !deleted &&
      ((old.is_secret && !row.is_secret && row.kind === 'entity') ||
        ((row.kind === 'schema' || row.kind === 'entity') && old.policy !== row.policy));
    const result = await this.db.query(
      `WITH next AS (
     UPDATE tenant_sync_state SET last_seq=last_seq+1,updated_at=clock_timestamp() WHERE tenant_id=$1 RETURNING last_seq
   ) INSERT INTO sync_log(tenant_id,seq,entity_id,record_kind,record_key,op_kind,revision,is_secret,
     sync_policy,payload_jsonb,actor_id,connection_id,operation_id,dependency_ids,was_public,refresh_snapshot)
     SELECT $1,last_seq,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15 FROM next RETURNING seq`,
      [
        auth.tenantId,
        row.entity_id,
        row.kind,
        row.key,
        op,
        deleted ? response.revision : row.revision,
        row.is_secret,
        row.policy,
        deleted ? {} : row.payload,
        auth.actorId,
        auth.connection.id,
        id,
        row.deps,
        old?.is_secret === false,
        refresh,
      ],
    );
    this.seq = Number(result.rows[0].seq);
  }
}
