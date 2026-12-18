import { checkWorkspaceAccess } from './workspace.ts';
import { isWorkspaceTrait, isWorkspaceEdge } from './workspace-visibility.ts';
import { checkArchive } from './container-references.ts';
import { checkAndroidProjectionSize } from './android-size.ts';
import type { Client } from 'pg';
import {
  ActionError,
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

  async verifyProjections(tenant: string, ids: string[]) {
    const result = await this.db.query(
      `SELECT 1 FROM text_projection_state s JOIN entities e USING(tenant_id,entity_id)
       WHERE e.deleted_at IS NULL AND s.tenant_id=$1 AND s.entity_id=ANY($2::uuid[]) AND
       (s.projection_status<>'ready' OR s.accepted_revision<>s.projected_revision
        OR s.intact IS NOT TRUE) LIMIT 1`,
      [tenant, ids],
    );
    if (result.rowCount) throw new ActionError(503, 'projection_pending', 'Text projection pending.');
  }

  // Persist overlap before sealing, including visibility changes to a Span Entity.
  async sealProjection(tenant: string, id: string) {
    await this.db.query(
      `UPDATE entity_text_spans m SET label_redacted=true
       WHERE m.tenant_id=$1 AND m.entity_id=$2 AND NOT m.label_redacted AND EXISTS (
         SELECT 1 FROM entity_text_spans r JOIN entities p ON p.tenant_id=r.tenant_id AND p.entity_id=r.span_entity_id
         WHERE r.tenant_id=m.tenant_id AND r.entity_id=m.entity_id
         AND (r.is_secret OR p.is_secret OR p.deleted_at IS NOT NULL)
         AND r.start_utf16<m.end_utf16 AND m.start_utf16<r.end_utf16)`,
      [tenant, id],
    );
    await this.db.query(
      `UPDATE entity_text_streams s SET projection_digest=i.digest
      FROM text_projection_integrity i WHERE s.tenant_id=$1 AND s.entity_id=$2
      AND s.tenant_id=i.tenant_id AND s.entity_id=i.entity_id`,
      [tenant, id],
    );
  }

  async prepare(auth: ActionAuthContext, input: Record<string, unknown>, strict: boolean, inbound = false) {
    // Serialize before taking any endpoint locks. The counter and receipt
    // become visible together only when the surrounding transaction commits.
    await lockSequence(this.db, auth.tenantId);
    await checkWorkspaceAccess(this.db, auth, input, { strict });
    const key = identity(input);
    // Check before constructing a conflict response containing a server snapshot.
    if (
      !inbound &&
      key &&
      (
        await this.db.query(
          `SELECT 1 FROM graph_sync_records r JOIN android_hidden_entities h
      ON h.tenant_id=r.tenant_id AND h.entity_id=ANY(r.deps) WHERE r.tenant_id=$1 AND r.key=$2 LIMIT 1`,
          [auth.tenantId, key],
        )
      ).rowCount
    )
      throw new ActionNotFoundError();
    const row = (this.previous = key ? await this.lookup(auth.tenantId, key) : undefined);
    if (
      row &&
      ((row.is_secret && !canReadSecrets(auth.scopes)) ||
        auth.excludedEntityIds.some((id) => row.deps.includes(id.toLowerCase())))
    ) {
      if (strict) throw new ActionNotFoundError();
      return;
    }
    const affected = new Set(row?.deps ?? []);
    for (const key of ['entity_id', 'source_id', 'target_id', 'container_id', 'target_entity_id']) {
      if (typeof input[key] === 'string') affected.add(input[key]);
    }
    if (typeof input.scope === 'string' && input.scope.startsWith('entity:'))
      affected.add(input.scope.slice(7));
    if (affected.size) await this.verifyProjections(auth.tenantId, [...affected]);
    if (
      strict &&
      row?.kind === 'entity' &&
      (!canReadSecrets(auth.scopes) || auth.excludedEntityIds.length > 0) &&
      (
        await this.db.query(
          `SELECT 1 FROM entity_text_spans m JOIN entities e ON e.tenant_id=m.tenant_id AND e.entity_id=m.span_entity_id
       WHERE m.tenant_id=$1 AND m.entity_id=$2 AND ((NOT $4 AND (m.is_secret OR e.is_secret OR e.deleted_at IS NOT NULL)) OR e.entity_id=ANY($3::uuid[])) LIMIT 1`,
          [auth.tenantId, row.entity_id, auth.excludedEntityIds, canReadSecrets(auth.scopes)],
        )
      ).rowCount
    )
      throw new ActionNotFoundError();
    if (!strict) return;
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

  async deleteAndLog(auth: ActionAuthContext, operation: string, input: Record<string, unknown>) {
    const name = input.source_id ? 'edge_delete' : 'entity_delete';
    this.previous = await this.lookup(auth.tenantId, identity(input));
    const { revision } = await this.remove(auth.tenantId, name, input);
    await this.append(auth, operation, { actionName: name, response: { status: 'deleted', revision } });
  }

  async remove(tenant: string, name: string, input: Record<string, unknown>, auth?: ActionAuthContext) {
    const row = this.previous;
    if (!row) throw new ActionNotFoundError();
    if (auth && name === 'entity_delete' && row.entity_id) await checkArchive(this.db, auth, row.entity_id);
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
    const workspace = isWorkspaceTrait(input.trait_name) || isWorkspaceEdge(input.relation_type);
    return { revision, meta: { entityIds: row.deps, sawSecret: row.is_secret, ...(workspace && { workspace }) } };
  }

  async append(
    auth: ActionAuthContext,
    id: string,
    { actionName, response }: Pick<Operation, 'actionName' | 'response'>,
    created = false,
  ) {
    if (response.status === 'not_found' || response.status === 'conflict') return;
    const deleted = response.status === 'deleted';
    const old = created || actionName === 'text_stream' ? undefined : this.previous;
    const row = deleted
      ? old
      : await this.lookup(
          auth.tenantId,
          actionName === 'text_stream' ? 'text/' + response.entity_id : identity(response),
        );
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
    // A Span Entity's visibility is also part of its parent's read model.
    // Publish a fresh invalidation even when the child itself is now hidden.
    if (row.kind === 'entity' && old && (deleted || old.is_secret !== row.is_secret)) {
      const parents = await this.db.query(
        `SELECT DISTINCT m.entity_id FROM entity_text_spans m
        JOIN entities e USING(tenant_id,entity_id)
        WHERE m.tenant_id=$1 AND m.span_entity_id=$2 AND e.deleted_at IS NULL`,
        [auth.tenantId, row.entity_id],
      );
      for (const parent of parents.rows) {
        await this.verifyProjections(auth.tenantId, [parent.entity_id]);
        // Redaction changes edit coordinates even when the Loro image is
        // unchanged. Serialize the new revision with ordinary text commits.
        await this.db.query(
          `WITH advanced AS (
             UPDATE entity_text_streams SET accepted_revision=accepted_revision+1,
               projected_revision=projected_revision+1,updated_at=now()
             WHERE tenant_id=$1 AND entity_id=$2 RETURNING projected_revision
           ) INSERT INTO text_stream_commits(tenant_id,entity_id,operation_id,revision,response_json)
             SELECT $1,$2,$3,projected_revision,jsonb_build_object('visibility',true) FROM advanced`,
          [auth.tenantId, parent.entity_id, id],
        );
        await checkAndroidProjectionSize(this.db, auth.tenantId, parent.entity_id);
        await this.sealProjection(auth.tenantId, parent.entity_id);
        await this.append(auth, id, { actionName: 'text_stream', response: parent });
      }
    }
  }
}
