import { z } from 'zod';
import { managedSchema } from './library-traits.ts';
import type { Client } from 'pg';
import {
  ActionConflictError,
  ActionForbiddenError,
  ActionNotFoundError,
  type ActionAuthContext,
  type LibraryItem,
  type PrivateAsset,
} from '../index.ts';
import type { PostgresActionStore } from './index.ts';
import type { SyncWriter } from './sync-write.ts';

// Deny the complete dependency closure before selecting, aggregating or ranking.
// A stream supersedes an imported snapshot. Never fall back to its old plaintext.
// UNION terminates even on cyclic references. No secret scope lifts this mask.
export function visibility(backfill = false, nativeStreams = false) {
  return `WITH RECURSIVE dependencies(parent,child) AS (
 SELECT source_id,target_id FROM edges WHERE tenant_id=$1 AND relation_type IN
 ('owns','includes','contains_span','transcludes','reading_order','pulls')
 UNION SELECT target_id,source_id FROM edges WHERE tenant_id=$1 AND relation_type IN ('transcludes','pulls')
 UNION SELECT scope_entity_id,entity_id FROM traits WHERE tenant_id=$1 AND scope_entity_id IS NOT NULL
 UNION SELECT scope_entity_id,target_id FROM edges WHERE tenant_id=$1 AND scope_entity_id IS NOT NULL
 UNION SELECT scope_entity_id,source_id FROM edges WHERE tenant_id=$1 AND scope_entity_id IS NOT NULL
 UNION SELECT scope_entity_id,container_id FROM resolver_slots WHERE tenant_id=$1 AND scope_entity_id IS NOT NULL
 UNION SELECT container_id,target_entity_id FROM resolver_slots WHERE tenant_id=$1
 UNION SELECT target_entity_id,container_id FROM resolver_slots WHERE tenant_id=$1
 ${
   nativeStreams
     ? `UNION SELECT span_entity_id,entity_id FROM entity_text_spans WHERE tenant_id=$1
 UNION SELECT target_id,source_id FROM edges WHERE tenant_id=$1 AND relation_type IN ('derived_from','includes','contains_span','verified_by')`
     : ''
 }
 UNION SELECT parent_id,entity_id FROM source_documents WHERE tenant_id=$1
 UNION SELECT unnest(source_ids),entity_id FROM source_documents WHERE tenant_id=$1
 UNION SELECT (candy_asset->>'source')::uuid,entity_id FROM source_documents WHERE tenant_id=$1
), denied(id) AS (
 (SELECT entity_id FROM entities WHERE tenant_id=$1 AND
  (deleted_at IS NOT NULL OR is_secret OR entity_id=ANY($2::uuid[]))
 UNION SELECT entity_id FROM android_hidden_entities WHERE tenant_id=$1
 UNION SELECT consumer_entity_id FROM consumer_invalidations WHERE tenant_id=$1
 UNION SELECT entity_id FROM traits WHERE tenant_id=$1 AND (is_secret OR trait_name='#secret')
 UNION SELECT unnest(ARRAY[source_id,target_id]) FROM edges WHERE tenant_id=$1 AND is_secret AND relation_type<>'contains_span'
 UNION SELECT target_id FROM edges WHERE tenant_id=$1 AND is_secret AND relation_type='contains_span'
 UNION SELECT unnest(ARRAY[container_id,target_entity_id]) FROM resolver_slots WHERE tenant_id=$1 AND is_secret
 UNION SELECT s.entity_id FROM text_projection_state s LEFT JOIN source_documents d USING(tenant_id,entity_id)
 WHERE s.tenant_id=$1 ${backfill ? 'AND s.entity_id<>$3' : ''} AND (s.intact IS NOT TRUE OR s.projection_status<>'ready'
   OR s.accepted_revision<>s.projected_revision OR (${nativeStreams ? 'd.entity_id IS NOT NULL AND' : ''} s.projected_revision IS DISTINCT FROM d.stream_revision))
 UNION SELECT m.entity_id FROM entity_text_spans m WHERE m.tenant_id=$1 AND
 (${nativeStreams ? "m.is_secret OR m.label='#secret' OR" : ''} m.span_entity_id=ANY($2::uuid[]) OR EXISTS (SELECT 1 FROM traits t WHERE t.tenant_id=m.tenant_id
    AND t.entity_id=m.span_entity_id AND (t.trait_name='#secret' OR t.is_secret)))
 ${nativeStreams ? `UNION SELECT span_entity_id FROM entity_text_spans WHERE tenant_id=$1
 AND (is_secret OR label='#secret')` : ''}
 UNION SELECT d.entity_id FROM source_documents d WHERE d.tenant_id=$1 AND stream_revision IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM text_projection_state s WHERE s.tenant_id=d.tenant_id AND s.entity_id=d.entity_id)
 UNION SELECT d.entity_id FROM source_documents d WHERE d.tenant_id=$1 AND d.candy_asset ? 'source'
 AND NOT EXISTS (SELECT 1 FROM source_documents src WHERE src.tenant_id=d.tenant_id
 AND src.entity_id=(d.candy_asset->>'source')::uuid AND src.digest=d.candy_asset->>'sha256')
 UNION SELECT d.entity_id FROM source_documents d JOIN entities e USING(tenant_id,entity_id)
 WHERE d.tenant_id=$1 AND (NOT active OR d.revision<>e.revision))
 UNION SELECT child FROM dependencies JOIN denied ON parent=id
), permitted AS NOT MATERIALIZED (
 SELECT d.* FROM source_documents d WHERE tenant_id=$1 AND active AND NOT EXISTS
 (SELECT 1 FROM denied WHERE id=d.entity_id)
)`;
}
export const permitted = visibility();

export interface Document {
  entity_id: string;
  item: LibraryItem;
  digest: string | null;
  mime: string | null;
  generation: string;
  parent_id: string | null;
  ordinal: number | null;
  candy_asset: (PrivateAsset & { source?: string }) | null;
}
export const conflict = (): never => {
  throw new ActionConflictError('Revision or operation changed.');
};
export function requireMatch(a: unknown, b: unknown) {
  if (a !== b) conflict();
}

export class LibraryGraph {
  readonly db: Client;
  readonly auth: ActionAuthContext;
  readonly operation: string;
  readonly store: PostgresActionStore;
  readonly writer: SyncWriter;
  constructor(
    db: Client,
    auth: ActionAuthContext,
    operation: string,
    store: PostgresActionStore,
    writer: SyncWriter,
  ) {
    this.db = db;
    this.auth = auth;
    this.operation = operation;
    this.store = store;
    this.writer = writer;
  }
  get tenant() {
    return this.auth.tenantId;
  }
  get permissions() {
    return [this.tenant, this.auth.excludedEntityIds];
  }
  async document(id: string) {
    const row = (
      await this.db.query<Document>(permitted + ' SELECT * FROM permitted WHERE entity_id=$3', [
        ...this.permissions,
        id,
      ])
    ).rows[0];
    if (!row) throw new ActionNotFoundError();
    return row;
  }
  async children(id: string) {
    return (
      await this.db.query<Document>(
        permitted + ' SELECT * FROM permitted WHERE parent_id=$3 ORDER BY ordinal,entity_id',
        [...this.permissions, id],
      )
    ).rows;
  }
  async allowed(id: string, backfill = false) {
    const sql = visibility(backfill);
    const row = await this.db.query(
      sql +
        ` SELECT 1 FROM entities WHERE tenant_id=$1 AND entity_id=$3
      AND NOT EXISTS (SELECT 1 FROM denied WHERE id=$3)`,
      [...this.permissions, id],
    );
    if (!row.rowCount) throw new ActionNotFoundError();
  }
  async log(response: Record<string, unknown>, actionName = 'upsert') {
    await this.writer.append(this.auth, this.operation, { response, actionName }, true);
  }
  async create() {
    const { entity_id } = await this.store.insertEntity(this.tenant, {});
    await this.log({ entity_id });
    return entity_id;
  }
  async advance(entity_id: string, revision: number) {
    const entity = await this.store.updateEntity(this.tenant, entity_id, revision, {});
    await this.log({ entity_id });
    return entity.revision;
  }
  async edge(
    source_id: string,
    target_id: string,
    relation_type: string,
    sort_order = 0,
    props: Record<string, string | number> = {},
    scope = 'global',
  ) {
    const key = { source_id, target_id, relation_type, scope };
    await this.store.edges.save(
      this.tenant,
      { ...key, sort_order, props, operation_id: this.operation },
      false,
    );
    await this.log(key);
  }
  async provision(trait_name: string, definition: z.ZodType = managedSchema(trait_name)) {
    const params = [this.tenant, trait_name];
    if (
      !(
        await this.db.query(
          'SELECT 1 FROM managed_trait_schemas WHERE tenant_id=$1 AND trait_name=$2',
          params,
        )
      ).rowCount
    ) {
      if (
        ['#run-step', '#runtime-fact', '#delivery', '#inbox', '#health', '#run-log'].includes(trait_name) &&
        !this.auth.scopes.includes('schema:write')
      )
        throw new ActionForbiddenError();
      if (await this.store.traits.active(this.tenant, trait_name)) throw new ActionForbiddenError();
      await this.store.schemas.change(this.auth, {
        operation_id: this.operation,
        trait_name,
        base_version: 0,
        schema: z.record(z.string(), z.json()).parse(z.toJSONSchema(definition)),
        sync_policy:
          trait_name === '#run-step' || trait_name === '#run-log' || trait_name === '#policy'
            ? 'lazy'
            : 'eager',
        description: 'Managed by the library',
      });
      await this.db.query('INSERT INTO managed_trait_schemas VALUES($1,$2)', params);
      await this.log({ trait_name }, 'schema_apply');
    }
  }
  async trait(
    entity_id: string,
    trait_name: string,
    data: Record<string, unknown>,
    sensor?: string,
    layer = 'global',
  ) {
    const scope = trait_name === '#candy' ? 'client:web-canvas' : layer;
    const marker = ['#playbook', '#sensor', '#policy'].includes(trait_name) && Object.keys(data).length === 0;
    const definition = marker
      ? z.union([managedSchema(trait_name), z.strictObject({})])
      : managedSchema(trait_name);
    const validated = definition.parse(data);
    await this.provision(trait_name, definition);
    let version = 1;
    if (marker) {
      const current = await this.store.traits.active(this.tenant, trait_name);
      if (!current) throw new ActionForbiddenError();
      version = current.active_version;
      if (!(current.schema as { anyOf?: unknown }).anyOf) {
        if (!this.auth.scopes.includes('schema:write')) throw new ActionForbiddenError();
        const result = await this.store.schemas.change(this.auth, {
          operation_id: this.operation,
          trait_name,
          base_version: version,
          schema: z.record(z.string(), z.json()).parse(z.toJSONSchema(definition)),
          sync_policy: trait_name === '#policy' ? 'lazy' : 'eager',
          description: 'Category marker and legacy Candy data',
        });
        version = result.active_version;
        await this.log({ trait_name }, 'schema_apply');
      }
    }
    const key = { entity_id, trait_name, scope };
    await this.store.traits.save(
      this.tenant,
      {
        ...key,
        operation_id: this.operation,
        data: validated,
        ...(sensor
          ? {
              verified_at: String(data.verified_at ?? new Date().toISOString()),
              stale_after: String(data.stale_after ?? new Date(Date.now() + 86400000).toISOString()),
              source_sensor_id: sensor,
            }
          : {}),
      } as Parameters<typeof this.store.traits.save>[1],
      version,
      false,
    );
    await this.log(key);
  }
  async save(doc: Document) {
    const { item } = doc;
    const searchable = [
      item.text,
      item.visual?.style,
      item.visual?.composition,
      ...(item.visual?.palette ?? []),
    ]
      .filter(Boolean)
      .join(' ');
    await this.db.query(
      `INSERT INTO source_documents
      (tenant_id,entity_id,revision,kind,source_id,parent_id,ordinal,source_ids,digest,mime,item,generation,candy_asset,searchable)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT(tenant_id,entity_id) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,
      digest=excluded.digest,mime=excluded.mime,item=excluded.item,generation=excluded.generation,
      candy_asset=excluded.candy_asset,searchable=excluded.searchable,source_ids=excluded.source_ids`,
      [
        this.tenant,
        doc.entity_id,
        item.revision,
        item.kind,
        doc.parent_id ? null : item.source_id,
        doc.parent_id,
        doc.ordinal,
        item.source_ids,
        doc.digest,
        doc.mime,
        item,
        doc.generation,
        doc.candy_asset,
        searchable,
      ],
    );
    await this.trait(doc.entity_id, '#source', {
      kind: item.kind,
      status: item.status,
      revision: item.revision,
    });
  }
  async job(
    entity_id: string,
    generation: string,
    kind: string,
    model?: string,
    policyRevision?: number,
    reserved?: number,
    documentRevision?: number,
  ) {
    const { actorId, connection, credentialEpoch } = this.auth;
    return (
      await this.db.query<{ job_id: string }>(
        `INSERT INTO source_jobs
      (tenant_id,entity_id,generation,kind,actor_id,connection_id,epoch,model,policy_revision,reserved,document_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING job_id`,
        [
          this.tenant,
          entity_id,
          generation,
          kind,
          actorId,
          connection.id,
          credentialEpoch,
          model,
          policyRevision,
          reserved,
          documentRevision,
        ],
      )
    ).rows[0]!.job_id;
  }
}
