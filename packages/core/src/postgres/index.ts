import { workspaceVisibility, visibleDocument, isWorkspaceEdge, isWorkspaceTrait } from './workspace-visibility.ts';
import { checkWorkspaceAccess, lockGoalRemoval, validateWorkspaceWrite } from './workspace.ts';
export { workspaceList, workspaceValidate, workspaceChoices } from './workspace.ts';
import { playbookStore } from './playbooks.ts';
export { cleanExpiredPublications } from './library-cleanup.ts';
import type { LibraryProvider, MediaVariant } from '../index.ts';
import { libraryStore } from './library.ts';
import { containerStore } from './containers.ts';
import { publishGraphEdit } from './android-graph.ts';
import { PostgresTextStreams } from './text-streams.ts';
export type { StreamJob } from './text-streams.ts';
import { pull, lazy, partition, requireRead, type PullOptions } from './sync-read.ts';
import { SyncWriter, lockSequence } from './sync-write.ts';
import { allowed, graphVisible, permissions } from './visibility.ts';
import { edgeStore } from './edges.ts';
import { traitStore } from './traits.ts';
import { schemaStore } from './schemas.ts';
import { Client } from 'pg';
import {
  ActionAuthError,
  ActionConflictError,
  ActionForbiddenError,
  validScopes,
  type ActionAuthContext,
  type ActionStore,
  type Entity,
  type EntityChanges,
  type Operation,
} from '../index.ts';

export async function withPgClient<T>(connectionString: string, fn: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end();
  }
}

interface Tenant {
  tenantId: string;
  ownerHash: string;
  credentialEpoch: number;
}
const tenantFields =
  'tenant_id AS "tenantId", owner_hash AS "ownerHash", credential_epoch::int AS "credentialEpoch"';
const entityFields = `entity_id, revision, is_secret, sync_policy, verified_at, stale_after,
  source_sensor_id, created_at, updated_at`;
type Row = Omit<Entity, 'created_at' | 'updated_at' | 'verified_at' | 'stale_after' | 'revision'> & {
  created_at: Date;
  updated_at: Date;
  verified_at: Date | null;
  stale_after: Date | null;
  revision: string;
};
function entity(row: Row): Entity {
  return {
    ...row,
    revision: Number(row.revision),
    verified_at: row.verified_at?.toISOString() ?? null,
    stale_after: row.stale_after?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export class PostgresActionStore implements ActionStore {
  readonly containers;
  readonly schemas;
  readonly text;
  readonly traits;
  readonly edges;
  readonly graphRead;
  private readonly db: Client;
  private readonly writer: SyncWriter;
  get syncSeq() {
    return this.writer.seq;
  }
  async checkWorkspaceReplay(auth: ActionAuthContext, key: Record<string, unknown>, ids?: string[]) {
    if (!ids && !isWorkspaceTrait(key.trait_name) && !isWorkspaceEdge(key.relation_type)) return;
    await lockSequence(this.db, auth.tenantId);
    await checkWorkspaceAccess(this.db, auth, key, { deletedIds: ids });
  }
  validateWorkspaceWrite(auth: ActionAuthContext, input: Record<string, unknown>, existing: boolean, deleting = false) {
    return validateWorkspaceWrite(this.db, auth, input, existing, deleting);
  }
  async prepareMutation(...args: Parameters<SyncWriter['prepare']>) {
    await this.writer.prepare(...args);
    const [auth, input] = args;
    if (
      typeof input.trait_name === 'string' &&
      (await this.db.query('SELECT 1 FROM managed_trait_schemas WHERE tenant_id=$1 AND trait_name=$2',
        [auth.tenantId, input.trait_name])).rowCount
    ) throw new ActionForbiddenError();
    if (typeof input.entity_id !== 'string') return;
    const metadata = input.trait_name === '#android-note-meta' || input.trait_name === '#text-note';
    if (!metadata && input.is_secret === undefined && !args[2]) return;
    // The legacy reader has no graph visibility model. Do not allow a
    // policy change on a mapped note or its Spans while D1 serves reads.
    const blocked = await this.db.query(
      `SELECT 1 FROM android_notes n JOIN android_journal_authority a USING(tenant_id,journal)
       WHERE n.tenant_id=$1 AND ((n.entity_id=$2 AND $3::boolean) OR
         ((a.authority<>'postgres' OR NOT a.active) AND (n.entity_id=$2 OR EXISTS (
           SELECT 1 FROM entity_text_spans m WHERE m.tenant_id=n.tenant_id AND m.entity_id=n.entity_id
           AND m.span_entity_id=$2)))) LIMIT 1`,
      [auth.tenantId, input.entity_id, metadata],
    );
    if (blocked.rowCount) throw new ActionConflictError('Journal record is managed by the bridge.');
  }
  async deleteRecord(tenant: string, name: string, input: Record<string, unknown>, auth: ActionAuthContext) {
    if (input.relation_type !== 'goal_member' || input.incident_links === undefined)
      return this.writer.remove(tenant, name, input, auth);

    const links = await lockGoalRemoval(this.db, tenant, input);
    // Keep the membership prepared for the dispatcher's final sync entry.
    const writer = new SyncWriter(this.db);
    const endpoints = new Set<string>();
    let sawSecret = false;
    for (const link of links) {
      const key = { ...link, base_revision: link.revision };
      await writer.prepare(auth, key, true);
      const { revision, meta } = await writer.remove(tenant, 'edge_delete', key, auth);
      for (const id of meta.entityIds) endpoints.add(id);
      sawSecret ||= meta.sawSecret;
      await writer.append(auth, String(input.operation_id), {
        actionName: 'edge_delete', response: { status: 'deleted', revision },
      });
    }
    const result = await this.writer.remove(tenant, name, input, auth);
    for (const id of result.meta.entityIds) endpoints.add(id);
    result.meta.entityIds = [...endpoints];
    result.meta.sawSecret ||= sawSecret;
    return result;
  }
  readonly library;
  readonly playbooks;
  async processEnrichmentJob(auth: ActionAuthContext, id: string) {
    if (!this.library) throw new ActionForbiddenError();
    return this.library.process(auth, id);
  }
  async resolveMedia(auth: ActionAuthContext, id: string, variant: MediaVariant) {
    if (!this.library) throw new ActionForbiddenError();
    return this.library.resolve(auth, id, variant);
  }
  constructor(db: Client, provider?: LibraryProvider) {
    this.writer = new SyncWriter(db);
    this.text = new PostgresTextStreams(db, this.writer, this);
    this.db = db;
    this.library = provider ? libraryStore(db, this, this.writer, provider) : undefined;
    this.playbooks = provider ? playbookStore(db, this, this.writer, provider) : undefined;
    this.graphRead = {
      entities: async (auth: ActionAuthContext, ids: string[]) => {
        const { rows } = await db.query<Row>(
          `${workspaceVisibility} SELECT ${entityFields} FROM entities e
           WHERE tenant_id=$1 AND ${visibleDocument} AND ${allowed('e')} AND entity_id=ANY($4::uuid[])
           ORDER BY array_position($4,entity_id)`,
          [...permissions(auth), ids],
        );
        return rows.map(entity);
      },
    };
    this.edges = edgeStore(db);
    this.traits = traitStore(db);
    this.schemas = schemaStore(db);
    this.containers = containerStore(db, this.writer, this);
  }

  // One client per request. Permission checks, reads and writes all bypass Hyperdrive's query cache.
  async transaction<T>(run: (store: this) => Promise<T>): Promise<T> {
    this.writer.seq = undefined;
    await this.db.query('BEGIN');
    try {
      const result = await run(this);
      await this.db.query('COMMIT');
      return result;
    } catch (error) {
      this.writer.seq = undefined;
      await this.db.query('ROLLBACK');
      throw error;
    }
  }

  private async readSync<T>(auth: ActionAuthContext, run: (verified: ActionAuthContext) => Promise<T>) {
    requireRead(auth);
    if (auth.revokedAtMs !== null || (auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now()))
      throw new ActionAuthError();
    return this.transaction(async () => {
      await this.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const verified = await this.verifyConnectionPolicy(auth);
      requireRead(verified);
      return run(verified);
    });
  }
  pullSync(auth: ActionAuthContext, options: PullOptions) {
    return this.readSync(auth, (verified) => pull(this.db, verified, options, this.text.checkRevision));
  }
  lazyResponse(auth: ActionAuthContext, id: string, names?: string[]) {
    return this.readSync(auth, async (verified) => ({
      ...(await partition(verified)),
      traits: await lazy(this.db, verified, id, names),
    }));
  }
  async fetchLazyEntityTraits(auth: ActionAuthContext, id: string, names?: string[]) {
    return (await this.lazyResponse(auth, id, names)).traits;
  }
  async compactSyncLog(tenant: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('Invalid sequence');
    return this.transaction(async () => {
      await lockSequence(this.db, tenant);
      const { rows } = await this.db.query(
        `UPDATE tenant_sync_state SET
        compaction_floor_seq=greatest(compaction_floor_seq,least(last_seq,$2)),updated_at=now()
        WHERE tenant_id=$1 RETURNING compaction_floor_seq`,
        [tenant, seq],
      );
      const floor = Number(rows[0].compaction_floor_seq);
      await this.db.query('DELETE FROM sync_log WHERE tenant_id=$1 AND seq<=$2', [tenant, floor]);
      return floor;
    });
  }

  async ensureTenantForOwner(ownerHash: string): Promise<Tenant> {
    const result = await this.db.query<Tenant>(
      `INSERT INTO tenants(owner_hash) VALUES ($1)
      ON CONFLICT (owner_hash) DO UPDATE SET owner_hash=excluded.owner_hash RETURNING ${tenantFields}`,
      [ownerHash],
    );
    return result.rows[0]!;
  }

  async rotateTenantOwner(tenantId: string, hash: string): Promise<Tenant> {
    const result = await this.db.query<Tenant>(
      `UPDATE tenants SET owner_hash=$2, credential_epoch=credential_epoch+1,
      updated_at=now() WHERE tenant_id=$1 RETURNING ${tenantFields}`,
      [tenantId, hash],
    );
    if (!result.rows[0]) throw new ActionAuthError();
    return result.rows[0];
  }

  // Only call after successful owner authentication. This deployment has one configured owner.
  async bindWorkerOwner(hash: string): Promise<Tenant> {
    await this.db.query("SELECT pg_advisory_xact_lock(hashtext('activity_logger_worker_owner'))");
    const result = await this.db.query<Tenant>(
      `INSERT INTO tenants(owner_hash,worker_owner) VALUES ($1,true)
      ON CONFLICT (worker_owner) DO UPDATE SET owner_hash=excluded.owner_hash, updated_at=now(),
        credential_epoch=tenants.credential_epoch + (tenants.owner_hash <> excluded.owner_hash)::int
      RETURNING ${tenantFields}`,
      [hash],
    );
    return result.rows[0]!;
  }

  async upsertConnectionPolicy(auth: ActionAuthContext) {
    if (!validScopes(auth.scopes)) throw new ActionForbiddenError();
    await this.db.query(
      `INSERT INTO connection_policies
      (tenant_id,connection_id,owner_hash,credential_epoch,scopes,excluded_entity_ids,expires_at,revoked_at)
      VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7::double precision/1000),to_timestamp($8::double precision/1000))
      ON CONFLICT (tenant_id,connection_id) DO UPDATE SET
      owner_hash=excluded.owner_hash, credential_epoch=excluded.credential_epoch, scopes=excluded.scopes,
      excluded_entity_ids=excluded.excluded_entity_ids, expires_at=excluded.expires_at,
      revoked_at=excluded.revoked_at, updated_at=now()`,
      [
        auth.tenantId,
        auth.connection.id,
        auth.ownerHash,
        auth.credentialEpoch,
        auth.scopes,
        auth.excludedEntityIds,
        auth.expiresAtMs,
        auth.revokedAtMs,
      ],
    );
  }

  async revokeConnectionPolicy(tenantId: string, connectionId: string) {
    await this.db.query(
      `UPDATE connection_policies SET revoked_at=now(),updated_at=now()
      WHERE tenant_id=$1 AND connection_id=$2`,
      [tenantId, connectionId],
    );
  }

  // A single live read covers every subscriber, including policies revoked
  // outside the Worker and changes made while the Durable Object hibernated.
  async activeSyncConnections(tenantId: string, ids: string[]) {
    const { rows } = await this.db.query<{ connection_id: string; epoch: number; scopes: string[] }>(
      `SELECT p.connection_id, p.credential_epoch::int AS epoch, p.scopes
       FROM connection_policies p JOIN tenants t USING (tenant_id)
       WHERE tenant_id=$1 AND p.connection_id=ANY($2::text[])
         AND p.owner_hash=t.owner_hash AND p.credential_epoch=t.credential_epoch
         AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp())`,
      [tenantId, ids],
    );
    return new Map(rows.filter((r) => validScopes(r.scopes) && r.scopes.includes('graph:read'))
      .map((r) => [r.connection_id, r.epoch]));
  }

  async verifyConnectionPolicy(auth: ActionAuthContext): Promise<ActionAuthContext> {
    const { rows } = await this.db.query<{ scopes: string[]; excluded_entity_ids: string[] }>(
      `
      SELECT p.scopes,p.excluded_entity_ids FROM connection_policies p JOIN tenants t USING(tenant_id)
      WHERE tenant_id=$1 AND p.connection_id=$2 AND t.owner_hash=$3 AND t.credential_epoch=$4
        AND p.owner_hash=t.owner_hash AND p.credential_epoch=t.credential_epoch AND p.revoked_at IS NULL
        AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp()) FOR SHARE OF t,p`,
      [auth.tenantId, auth.connection.id, auth.ownerHash, auth.credentialEpoch],
    );
    const policy = rows[0];
    if (!policy) throw new ActionAuthError();
    if (!validScopes(policy.scopes) || !validScopes(auth.scopes)) throw new ActionForbiddenError();
    return {
      ...auth,
      scopes: auth.scopes.filter((s) => policy.scopes.includes(s)),
      excludedEntityIds: [...auth.excludedEntityIds, ...policy.excluded_entity_ids],
    };
  }

  async lockOperation(tenantId: string, operationId: string) {
    // Lock even absent receipts. Concurrent retries wait for the first transaction to commit.
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      tenantId + ':' + operationId,
    ]);
    const result = await this.db.query<Operation & { sync_seq: string | null }>(
      `SELECT sync_seq,action_name AS "actionName",
      payload_sha256 AS "payloadSha256",response_json AS response,replay_meta AS "replayMeta" FROM action_operations
      WHERE tenant_id=$1 AND operation_id=$2`,
      [tenantId, operationId],
    );
    if (result.rows[0]?.sync_seq) this.writer.seq = Number(result.rows[0].sync_seq);
    return result.rows[0];
  }

  async recordOperation(auth: ActionAuthContext, id: string, op: Operation) {
    const archived = op.replayMeta?.entityIds?.[0];
    if (archived && op.actionName === 'entity_delete' && op.response.status === 'deleted')
      await publishGraphEdit(this.db, auth, archived, null, id);
    // Compound operations already logged each individual change in this transaction.
    if (!op.compoundMutation) await this.writer.append(auth, id, op);
    await this.saveOperation(auth,id,op);
  }

  async saveOperation(auth: ActionAuthContext, id: string, op: Operation) {
    const { connection } = auth;
    await this.db.query(
      `INSERT INTO action_operations
      (tenant_id,operation_id,action_name,payload_sha256,actor_id,connection_id,client_name,connection_label,
       transport,entity_id,result_revision,response_json,replay_meta,sync_seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        auth.tenantId,
        id,
        op.actionName,
        op.payloadSha256,
        auth.actorId,
        connection.id,
        connection.clientName,
        connection.label,
        auth.transport,
        op.response.entity_id,
        op.response.revision,
        op.response,
        op.replayMeta,
        this.syncSeq,
      ],
    );
  }

  async insertEntity(tenant: string, values: EntityChanges) {
    const result = await this.db.query<Row>(
      `INSERT INTO entities
      (tenant_id,is_secret,sync_policy,verified_at,stale_after,source_sensor_id)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${entityFields}`,
      [
        tenant,
        values.is_secret ?? false,
        values.sync_policy ?? 'eager',
        values.verified_at,
        values.stale_after,
        values.source_sensor_id,
      ],
    );
    return entity(result.rows[0]!);
  }

  async findEntity(tenant: string, id: string, lock: boolean, auth?: ActionAuthContext) {
    const match = auth ? 'entity_id=$3 AND ' + visibleDocument : 'entity_id=$2';
    const result = await this.db.query<Row>(
      `${auth ? workspaceVisibility : ''} SELECT ${entityFields} FROM entities e
      WHERE tenant_id=$1 AND ${match} AND ${graphVisible('e')} AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
      auth ? [tenant, auth.excludedEntityIds, id] : [tenant, id],
    );
    return result.rows[0] && entity(result.rows[0]);
  }

  async updateEntity(tenant: string, id: string, revision: number, values: EntityChanges) {
    const params: unknown[] = [tenant, id, revision];
    const assignments = ['revision=revision+1', 'updated_at=clock_timestamp()'];
    for (const key of [
      'is_secret',
      'sync_policy',
      'verified_at',
      'stale_after',
      'source_sensor_id',
    ] as const) {
      if (values[key] !== undefined) assignments.push(key + '=$' + params.push(values[key]));
    }
    const result = await this.db.query<Row>(
      `UPDATE entities SET ${assignments.join(',')}
      WHERE tenant_id=$1 AND entity_id=$2 AND revision=$3 AND deleted_at IS NULL RETURNING ${entityFields}`,
      params,
    );
    if (!result.rows[0]) throw new Error('Lost locked Entity revision');
    return entity(result.rows[0]);
  }
}
export * from './android-import.ts';
