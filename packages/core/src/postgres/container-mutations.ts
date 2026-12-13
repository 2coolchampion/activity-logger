import type { Client } from 'pg';
import {
  ActionConflictError,
  ActionNotFoundError,
  ActionValidationError,
  canReadSecrets,
  parseScopeKey,
  requireRetirementAccess,
  type ActionAuthContext,
  type ContainerActionStore,
} from '../index.ts';
import { lockVisible } from '../actions/shared.ts';
import { publishGraphEdit } from './android-graph.ts';
import type { PostgresActionStore } from './index.ts';
import { lockSequence, type SyncWriter } from './sync-write.ts';
import { endpoint, inspect } from './container-references.ts';
import { materialize, sourceText } from './container-text.ts';
import { projectionPending } from './text-streams.ts';

export async function forkEntity(
  db: Client,
  writer: SyncWriter,
  store: PostgresActionStore,
  auth: ActionAuthContext,
  input: Parameters<ContainerActionStore['fork']>[1],
): ReturnType<ContainerActionStore['fork']> {
  const { consumer_id, target_id, scope, operation_id, detach } = input;
  const missing = { status: 'not_found' as const, target_id };
  await lockSequence(db, auth.tenantId);
  if (detach && !consumer_id) throw new ActionValidationError();
  const source = await endpoint(db, auth, target_id, true);
  if (
    !source ||
    (consumer_id && !(await endpoint(db, auth, consumer_id))) ||
    !(await lockVisible(auth, store, scope, consumer_id))
  )
    return missing;
  const key = { source_id: consumer_id ?? '', target_id, scope, relation_type: 'transcludes' };
  const old = consumer_id ? await store.edges.current(auth, key) : undefined;
  if ((detach && !old) || (old?.is_secret && !canReadSecrets(auth.scopes))) return missing;
  const data = await sourceText(db, auth, target_id);
  if (data?.excluded || (!canReadSecrets(auth.scopes) && data?.spans.some((m) => m.is_secret)))
    return missing;
  const is_secret = source.is_secret || !!data?.privateParent || !!old?.is_secret;
  const { entity_id } = await store.insertEntity(auth.tenantId, { is_secret });
  await writer.append(auth, operation_id, { actionName: 'entity_create', response: { entity_id } }, true);
  if (data) await materialize(store, auth, entity_id, operation_id, data);
  let edge_id: string | undefined;
  if (consumer_id) {
    if (detach) await writer.deleteAndLog(auth, operation_id, key);
    const next = { ...key, target_id: entity_id };
    const edge = await store.edges.save(
      auth.tenantId,
      { ...next, props: {}, operation_id, sort_order: 0 },
      is_secret,
    );
    edge_id = edge.edge_id;
    await writer.append(auth, operation_id, { actionName: 'edge_create', response: next }, true);
  }
  return { status: 'forked', target_id, entity_id, is_secret, ...(edge_id && { edge_id }) };
}

export async function retireContainer(
  db: Client,
  writer: SyncWriter,
  store: PostgresActionStore,
  auth: ActionAuthContext,
  input: Parameters<ContainerActionStore['retire']>[1],
): ReturnType<ContainerActionStore['retire']> {
  requireRetirementAccess(auth);
  const { container_id, operation_id, base_revision, impact_token, decisions, default_decision } = input;
  const tenant = auth.tenantId;
  await lockSequence(db, tenant);
  const data = await inspect(db, auth, container_id, true);
  if (!data) return { status: 'not_found', container_id };
  const { parent, owned, refs, report, token } = data;
  if (!data.complete) throw new ActionNotFoundError();
  if (parent.revision !== base_revision)
    return { status: 'conflict', container_id, current_revision: parent.revision };
  if (token !== impact_token)
    return { status: 'stale_impact', container_id, current_impact_token: token, ...report };

  const choices = new Map(decisions.map((d) => [d.entity_id, d.action]));
  const ids = new Set(owned.map((o) => o.entity_id));
  if (
    choices.size !== decisions.length ||
    decisions.some((d) => !ids.has(d.entity_id)) ||
    (!default_decision && report.impacted_items.some((i) => !choices.has(i.entity_id)))
  )
    throw new ActionValidationError();
  // A bridge tombstone covers one note. Never cascade into a mapped child
  // or detach markers that protect the note's historical text.
  const bridge = await db.query(
    `SELECT 1 FROM android_notes WHERE tenant_id=$1 AND entity_id=ANY($2::uuid[]) LIMIT 1`,
    [tenant, [container_id, ...ids]],
  );
  const bridged = bridge.rows.length > 0;
  if (bridged && ids.size)
    throw new ActionConflictError('Journal record is managed by the bridge.');
  await writer.verifyProjections(tenant, [container_id, ...ids]);
  // The sequence lock covers the graph and anchor checks through commit.
  // An arbitrary legacy edge, a second owner or a nested Container must never
  // grant permission to cascade a tombstone.
  const invalid = await db.query(
    `SELECT 1 FROM entity_text_spans a
     WHERE a.tenant_id=$1 AND (a.span_entity_id=$2 OR
       (a.span_entity_id=ANY($3::uuid[]) AND a.entity_id<>$2))
     UNION ALL
     SELECT 1 FROM edges e WHERE e.tenant_id=$1 AND e.relation_type='contains_span'
       AND (e.target_id=$2 OR (e.target_id=ANY($3::uuid[]) AND e.source_id<>$2)
         OR (e.source_id=$2 AND NOT EXISTS (
           SELECT FROM entity_text_spans a WHERE a.tenant_id=e.tenant_id AND a.entity_id=e.source_id
             AND a.span_entity_id=e.target_id AND a.edge_id=e.edge_id)))
     LIMIT 1`,
    [tenant, container_id, [...ids]],
  );
  if (invalid.rowCount || ids.size !== owned.length ||
      owned.some((item) => !item.edge_id || item.projected_revision !== null))
    throw new ActionConflictError('Retirement requires exclusively owned promoted Spans.');
  const kept_standalone: string[] = [],
    invalidated: string[] = [];
  for (const item of owned) {
    const id = item.entity_id;
    if ((choices.get(id) ?? default_decision) !== 'keep_standalone') {
      invalidated.push(id);
      continue;
    }
    const source = await sourceText(db, auth, id);
    if (!source) projectionPending();
    await materialize(store, auth, id, operation_id, source, parent.is_secret || item.is_secret);
    kept_standalone.push(id);
  }
  const removed = new Set([...invalidated, container_id]);
  for (const ref of refs) {
    if (!removed.has(ref.target_id)) continue;
    await db.query(
      `INSERT INTO consumer_invalidations AS previous
 (tenant_id,consumer_entity_id,target_entity_id,source_container_id,reason,operation_id,is_secret,scope_entity_ids)
 VALUES ($1,$2,$3,$4,$5,$6,$7,array_remove(ARRAY[$8::uuid],NULL))
 ON CONFLICT (tenant_id,consumer_entity_id,target_entity_id) DO UPDATE SET
 is_secret=previous.is_secret OR excluded.is_secret,scope_entity_ids=previous.scope_entity_ids||excluded.scope_entity_ids,updated_at=now()`,
      [
        tenant,
        ref.consumer_id,
        ref.target_id,
        container_id,
        ref.target_id === container_id ? 'container_retired' : 'invalidate_everywhere',
        operation_id,
        parent.is_secret || ref.is_secret || owned.some((o) => o.entity_id === ref.target_id && o.is_secret),
        parseScopeKey(ref.scope)!.entityId,
      ],
    );
  }
  // Android rollback verifies the retained projection against the last accepted text.
  // Otherwise remove anchors first so child tombstones cannot advance the parent revision.
  if (!bridged) {
    await db.query('DELETE FROM entity_text_streams WHERE tenant_id=$1 AND entity_id=$2', [
      tenant,
      container_id,
    ]);
  }
  const edges = await db.query(
    `SELECT l.source_id,l.target_id,l.relation_type,l.scope_id AS scope
 FROM edges l JOIN graph_sync_records g ON g.tenant_id=l.tenant_id AND g.key=l.source_id||'/'||l.target_id||'/contains_span/'||l.scope_id
 WHERE l.tenant_id=$1 AND l.source_id=$2 AND l.relation_type='contains_span' ORDER BY l.edge_id`,
    [tenant, container_id],
  );
  for (const edge of edges.rows) await writer.deleteAndLog(auth, operation_id, edge);
  await db.query("DELETE FROM edges WHERE tenant_id=$1 AND source_id=$2 AND relation_type='contains_span'", [
    tenant,
    container_id,
  ]);
  for (const entity_id of removed) await writer.deleteAndLog(auth, operation_id, { entity_id });
  if (bridged) await publishGraphEdit(db, auth, container_id, null, operation_id);
  return { status: 'retired', container_id, revision: base_revision + 1, kept_standalone, invalidated };
}
