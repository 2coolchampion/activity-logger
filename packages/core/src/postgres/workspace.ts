import { incidentLinks } from '../actions/sync.ts';
import type { Client } from 'pg';
import {
  satisfiesScopes,
  ActionConflictError,
  ActionForbiddenError,
  ActionNotFoundError,
  ActionValidationError,
  WorkspaceValidationError,
  type ActionAuthContext,
  type LibraryRequest,
} from '../index.ts';
import {
  GoalEdge,
  GoalMemberProps,
  validateGoalEdge,
  verifyWorkspaceRecord,
  type GoalMember,
  type GoalLink,
  type Verification,
  type WorkspaceTrait,
  type VerifierSpec,
  type ComponentDoc,
  type FeatureLesson,
} from '../workspace/index.ts';
import { validateAgainstJsonSchema } from '../schema-validator.ts';
import {
  workspaceNames,
  workspaceVisibility,
  isWorkspaceTrait,
  isWorkspaceEdge,
} from './workspace-visibility.ts';

type Input<N> = Extract<LibraryRequest, { name: N }>['input'];
function permissions(auth: ActionAuthContext) {
  if (!satisfiesScopes(auth.scopes, ['graph:read'])) throw new ActionForbiddenError();
  return [auth.tenantId, auth.excludedEntityIds];
}
const verifierName = '#verifier-spec';

// Count all links before resolving one. An ambiguous or absent link must
// never cause verifyWorkspaceRecord to fall back to a shipped verifier.
const linked = `${workspaceVisibility}, links AS (
 SELECT l.source_id,l.target_id AS verifier_id,l.revision::float8 AS link_revision,
        v.data_jsonb AS verifier,v.revision::float8 AS verifier_revision,definition.schema_jsonb AS verifier_schema
 FROM edges l JOIN traits v ON v.tenant_id=l.tenant_id AND v.entity_id=l.target_id
   AND v.trait_name='#verifier-spec' AND v.scope_key='global'
 JOIN trait_schemas vs ON vs.tenant_id=v.tenant_id AND vs.trait_name=v.trait_name AND vs.sync_policy='eager'
 JOIN trait_schema_versions definition ON definition.tenant_id=vs.tenant_id
   AND definition.trait_name=vs.trait_name AND definition.version=vs.active_version
 WHERE l.tenant_id=$1 AND l.relation_type='verified_by' AND l.scope_id='global'
   AND l.source_id<>l.target_id AND l.props_jsonb='{"contract":1}'::jsonb
   AND NOT EXISTS (SELECT FROM denied WHERE id IN (l.source_id,l.target_id))
   AND NOT EXISTS (SELECT FROM edges other WHERE other.tenant_id=$1
     AND other.source_id=l.source_id AND other.relation_type='verified_by' AND other.edge_id<>l.edge_id)
)`;
const schemaJoin = `JOIN trait_schemas s ON s.tenant_id=$1 AND s.trait_name=$3
 JOIN trait_schema_versions v ON v.tenant_id=$1 AND v.trait_name=$3 AND v.version=s.active_version`;

function failure(code: string): Verification {
  return {
    valid: false,
    diagnostics: [{ path: '$', code, message: 'Workspace record unavailable or invalid.' }],
  };
}

type ValidationContext = { schema_jsonb: unknown; verifier: unknown; verifier_schema: unknown };
function verify(kind: WorkspaceTrait, data: unknown, row: ValidationContext) {
  const result = verifyWorkspaceRecord(kind, data, row.verifier ?? null);
  if (!result.valid) return result;
  if (kind !== verifierName && !validateAgainstJsonSchema(row.verifier_schema, row.verifier).valid)
    return failure('INVALID_SCHEMA');
  return validateAgainstJsonSchema(row.schema_jsonb, data).valid ? result : failure('SCHEMA_MISMATCH');
}

export async function workspaceValidate(
  db: Client,
  auth: ActionAuthContext,
  { entity_id, trait_name, data }: Input<'workspace_validate'>,
): Promise<Verification> {
  const { rows } = await db.query(
    `${linked} SELECT v.schema_jsonb,l.verifier,l.verifier_schema FROM entities e ${schemaJoin}
     LEFT JOIN links l ON l.source_id=e.entity_id
     WHERE e.tenant_id=$1 AND e.entity_id=$4 AND s.sync_policy='eager'
       AND NOT EXISTS (SELECT FROM denied WHERE id=e.entity_id)
       AND (($3='#verifier-spec') = (l.verifier_id IS NULL))`,
    [...permissions(auth), trait_name, entity_id],
  );
  return rows.length ? verify(trait_name, data, rows[0]) : failure('NOT_FOUND');
}

interface DocumentRow extends ValidationContext {
  entity_id: string;
  revision: number;
  schema_version: number;
  active_version: number;
  data: unknown;
  verifier_id: string | null;
  verifier_revision: number | null;
  link_revision: number | null;
}
async function documents(
  db: Client,
  auth: ActionAuthContext,
  kind: WorkspaceTrait,
  limit: number,
  after?: string,
  id?: string,
) {
  const { rows } = await db.query<DocumentRow>(
    `${linked} SELECT t.entity_id,t.data_jsonb AS data,t.revision::float8 AS revision,t.schema_version,
       s.active_version,v.schema_jsonb,l.verifier_id,l.verifier_revision,l.link_revision,l.verifier,l.verifier_schema
     FROM traits t ${schemaJoin}
     LEFT JOIN links l ON l.source_id=t.entity_id
     WHERE t.tenant_id=$1 AND t.trait_name=$3 AND t.scope_key='global' AND s.sync_policy='eager'
       AND ($4::uuid IS NULL OR t.entity_id>$4) AND ($6::uuid IS NULL OR t.entity_id=$6)
       AND NOT EXISTS (SELECT FROM denied WHERE id=t.entity_id)
       AND (($3='#verifier-spec') = (l.verifier_id IS NULL))
     ORDER BY t.entity_id LIMIT $5`,
    [...permissions(auth), kind, after, limit + 1, id],
  );
  return page(rows, limit, ({ schema_jsonb, verifier, verifier_schema, data, ...fields }) => {
    const result = verify(kind, data, { schema_jsonb, verifier, verifier_schema });
    const malformed = result.diagnostics.some((d) => ['UNSAFE_INPUT', 'INVALID_SHAPE'].includes(d.code));
    return {
      ...fields,
      trait_name: kind,
      data: malformed ? null : data,
      diagnostics: result.diagnostics,
      schema_status: result.valid ? 'compatible' : 'needs_repair',
    };
  });
}
function page<T extends { entity_id: string }, R>(rows: T[], limit: number, project: (row: T) => R) {
  const next = rows.length > limit ? rows[limit - 1]!.entity_id : null;
  return { records: rows.slice(0, limit).map(project), next };
}

// The dispatcher holds the tenant sequence lock. Also fence direct callers
// using an autocommit client so they never receive a mixed page.
async function readPage<T>(db: Client, auth: ActionAuthContext, limit: number, load: () => Promise<T>) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new ActionValidationError();
  async function sequence() {
    const { rows } = await db.query('SELECT last_seq FROM tenant_sync_state WHERE tenant_id=$1', [
      auth.tenantId,
    ]);
    return Number(rows[0]?.last_seq ?? 0);
  }
  if (!satisfiesScopes(auth.scopes, ['graph:read'])) throw new ActionForbiddenError();
  const seq = await sequence();
  const result = await load();
  if (seq !== (await sequence())) throw new ActionConflictError('Workspace changed. Reload the page.');
  return { ...result, seq };
}

export async function workspaceChoices(
  db: Client,
  auth: ActionAuthContext,
  { query, after, limit }: Input<'workspace_choices'>,
) {
  // Titles come only from the first line of an intact native projection.
  // Never resurface a missing source from stale text or arbitrary Trait data.
  return readPage(db, auth, limit, async () => {
    const { rows } = await db.query<{ entity_id: string; kind: string; title: string }>(
      `${workspaceVisibility}, choices AS (
       SELECT e.entity_id,CASE WHEN p.entity_id IS NULL THEN 'entity'
         WHEN EXISTS (SELECT FROM traits c WHERE c.tenant_id=$1 AND c.entity_id=e.entity_id
           AND c.trait_name='#code' AND c.scope_key='global') THEN 'code' ELSE 'text' END AS kind,
         coalesce(nullif(left(btrim(split_part(p.plain_text,chr(10),1)),120),''),'Untitled') AS title
       FROM entities e LEFT JOIN entity_text_streams p USING(tenant_id,entity_id)
       WHERE e.tenant_id=$1 AND ($3::uuid IS NULL OR e.entity_id>$3)
         AND NOT EXISTS (SELECT FROM denied WHERE id=e.entity_id)
         AND NOT EXISTS (SELECT FROM source_documents d WHERE d.tenant_id=$1 AND d.entity_id=e.entity_id)
         AND NOT EXISTS (SELECT FROM traits t WHERE t.tenant_id=$1 AND t.entity_id=e.entity_id
           AND t.trait_name IN ('#source',${workspaceNames}))
         AND NOT EXISTS (SELECT FROM edges l WHERE l.tenant_id=$1 AND l.source_id=e.entity_id
           AND l.relation_type='verified_by')
     ) SELECT * FROM choices WHERE strpos(lower(title),lower($4))>0 ORDER BY entity_id LIMIT $5`,
      [...permissions(auth), after, query, limit + 1],
    );
    return page(rows, limit, (r) => r);
  });
}

async function requireGoal(db: Client, auth: ActionAuthContext, id: string) {
  const { records } = await documents(db, auth, '#goal', 1, undefined, id);
  if (records[0]?.schema_status !== 'compatible') throw new ActionNotFoundError();
}

const edgeFields = `l.edge_id,l.source_id,l.target_id,l.relation_type,l.scope_id AS scope,
 l.sort_order,l.props_jsonb AS props,l.revision::float8 AS revision`;
const members = `${workspaceVisibility}, members AS (
 SELECT ${edgeFields} FROM edges l
 WHERE l.tenant_id=$1 AND l.source_id=$3::uuid AND l.scope_entity_id=$3 AND l.target_id<>$3
   AND l.relation_type='goal_member' AND l.scope_id='entity:'||$3::uuid::text
   AND NOT EXISTS (SELECT FROM denied WHERE id IN (l.source_id,l.target_id))
)`;

async function goalPage(
  db: Client,
  auth: ActionAuthContext,
  { goal_id, limit, after, after_edge }: Input<'workspace_list'>,
) {
  if (!goal_id) throw new ActionValidationError();
  await requireGoal(db, auth, goal_id);
  const args = [...permissions(auth), goal_id];
  const { rows } = await db.query<GoalMember>(
    `${members} SELECT * FROM members WHERE ($4::uuid IS NULL OR target_id>$4) ORDER BY target_id LIMIT $5`,
    [...args, after, limit + 1],
  );
  const next = rows.length > limit ? rows[limit - 1]!.target_id : null;
  const records = rows
    .slice(0, limit)
    .filter((row) => GoalEdge.safeParse(row).success)
    .map((row) => ({ ...row, links: [] as GoalLink[] }));
  const sources = new Map(records.map((row) => [row.target_id, row]));
  // Repeat this member page with after_edge until next_edge is absent.
  const links = await db.query<GoalLink & { member_props: unknown }>(
    `${members} SELECT ${edgeFields},m.props AS member_props FROM edges l
     JOIN members m ON m.target_id=l.target_id
     WHERE l.tenant_id=$1 AND l.scope_entity_id=$3 AND l.scope_id='entity:'||$3::uuid::text
       AND l.relation_type='goal_link' AND l.source_id=ANY($4::uuid[]) AND l.source_id<>l.target_id
       AND ($5::uuid IS NULL OR l.edge_id>$5)
     ORDER BY l.edge_id LIMIT 101`,
    [...args, [...sources.keys()], after_edge],
  );
  for (const { member_props, ...link } of links.rows.slice(0, 100)) {
    if (GoalMemberProps.safeParse(member_props).success && GoalEdge.safeParse(link).success)
      sources.get(link.source_id)?.links.push(link);
  }
  return { records, next, ...(links.rows.length > 100 && { next_edge: links.rows[99]!.edge_id }) };
}

export async function workspaceList(db: Client, auth: ActionAuthContext, input: Input<'workspace_list'>) {
  return readPage(db, auth, input.limit, async () =>
    input.kind === 'goal-members'
      ? goalPage(db, auth, input)
      : documents(db, auth, input.kind, input.limit, input.after),
  );
}

// Called under the sequence lock before strict conflicts can include a
// snapshot. Normal writes and replays must pass exactly the same mask.
export async function checkWorkspaceAccess(
  db: Client,
  auth: ActionAuthContext,
  key: Record<string, unknown>,
  { strict, deletedIds }: { strict?: boolean; deletedIds?: string[] },
) {
  const trait = key.entity_id && isWorkspaceTrait(key.trait_name);
  if (!deletedIds && !trait && !isWorkspaceEdge(key.relation_type)) {
    // Non-strict handlers return their normal missing receipt via findEntity.
    // Strict writes must mask hidden documents before any revision snapshot.
    if (strict && key.entity_id) {
      const ids = [key.entity_id];
      if (typeof key.scope === 'string' && key.scope.startsWith('entity:')) ids.push(key.scope.slice(7));
      const hidden = await db.query(
        `${workspaceVisibility} SELECT FROM hidden_documents WHERE entity_id=ANY($3::uuid[])`,
        [auth.tenantId, auth.excludedEntityIds, ids],
      );
      if (hidden.rowCount) throw new ActionNotFoundError();
    }
    return;
  }
  if (!auth.scopes.includes('graph:read') || !auth.scopes.includes('graph:write'))
    throw new ActionForbiddenError();
  const scope = String(key.scope);
  const ids = new Set(
    (deletedIds ?? (trait ? [key.entity_id] : [key.source_id, key.target_id])).map((id) =>
      String(id).toLowerCase(),
    ),
  );
  if (scope.startsWith('entity:')) ids.add(scope.slice(7));
  const result = await db.query(
    `${workspaceVisibility} SELECT e.entity_id FROM entities e
     WHERE e.tenant_id=$1 AND e.entity_id=ANY($3::uuid[])
       AND NOT EXISTS (SELECT FROM denied WHERE id=e.entity_id)
     ORDER BY e.entity_id FOR UPDATE OF e`,
    [...permissions(auth), [...ids]],
  );
  if (result.rowCount !== ids.size) throw new ActionNotFoundError();
}

function requireValid(result: Verification) {
  const first = result.diagnostics[0];
  if (first?.code === 'NOT_FOUND') throw new ActionNotFoundError();
  if (first) throw new WorkspaceValidationError(first.code, first.path);
}

async function validateTrait(
  db: Client,
  auth: ActionAuthContext,
  input: Record<string, unknown>,
  kind: WorkspaceTrait,
  deleting: boolean,
) {
  const entity_id = String(input.entity_id);
  if (input.scope !== 'global') throw new WorkspaceValidationError('INVALID_SCOPE');
  if (deleting) {
    const used = await db.query(
      `SELECT FROM edges WHERE tenant_id=$1 AND (
        ($3::text='#verifier-spec' AND target_id=$2 AND relation_type='verified_by') OR
        ($3='#goal' AND scope_entity_id=$2 AND relation_type IN ('goal_member','goal_link'))
      ) LIMIT 1`,
      [auth.tenantId, entity_id, kind],
    );
    if (used.rowCount) throw new WorkspaceValidationError('RECORD_IN_USE');
    return;
  }
  const data = input.data as Input<'workspace_validate'>['data'];
  requireValid(await workspaceValidate(db, auth, { entity_id, trait_name: kind, data }));
  const target =
    kind === verifierName
      ? (data as VerifierSpec).target
      : kind === '#component-doc'
        ? (data as ComponentDoc).componentId
        : kind === '#feature-lesson'
          ? (data as FeatureLesson).slug
          : null;
  // The sequence lock serializes first publication too. Do not return the
  // conflicting document's identity, revision, or any part of its data.
  const collision = await db.query(
    `SELECT FROM traits t JOIN entities e USING(tenant_id,entity_id)
     WHERE t.tenant_id=$1 AND e.deleted_at IS NULL AND t.trait_name IN (${workspaceNames})
       AND ((t.entity_id=$2 AND (t.trait_name<>$3 OR
            ($3='#verifier-spec' AND t.data_jsonb->>'target' IS DISTINCT FROM $4::text)))
         OR (t.entity_id<>$2 AND t.trait_name=$3 AND ($3='#keymap-config'
            OR ($3='#verifier-spec' AND t.data_jsonb->>'target'=$4)
            OR ($3='#component-doc' AND t.data_jsonb->>'componentId'=$4)
            OR ($3='#feature-lesson' AND t.data_jsonb->>'slug'=$4))))
     LIMIT 1`,
    [auth.tenantId, entity_id, kind, target],
  );
  if (collision.rowCount) throw new WorkspaceValidationError('DUPLICATE_DOCUMENT');
}

async function validateVerifierLink(
  db: Client,
  auth: ActionAuthContext,
  source: string,
  target: string,
  input: Record<string, unknown>,
  deleting: boolean,
) {
  const props = input.props as Record<string, unknown> | undefined;
  if (
    source === target ||
    input.scope !== 'global' ||
    (!deleting && (props?.contract !== 1 || Object.keys(props).length !== 1))
  )
    throw new WorkspaceValidationError('INVALID_EDGE');
  const { rows } = await db.query(
    `SELECT t.trait_name,t.data_jsonb,
       EXISTS (SELECT FROM edges l WHERE l.tenant_id=$1 AND l.source_id=$2
         AND l.relation_type='verified_by' AND l.target_id<>$3) AS duplicate
     FROM entities e LEFT JOIN traits t ON t.entity_id=e.entity_id AND t.tenant_id=e.tenant_id
       AND t.trait_name IN (${workspaceNames})
     WHERE e.tenant_id=$1 AND e.entity_id=$2`,
    [auth.tenantId, source, target],
  );
  if (deleting) {
    if (rows.some((r) => r.trait_name)) throw new WorkspaceValidationError('RECORD_IN_USE');
    return;
  }
  const { records } = await documents(db, auth, verifierName, 1, undefined, target);
  const spec = records[0];
  if (!spec || spec.schema_status !== 'compatible') throw new ActionNotFoundError();
  for (const row of rows) {
    if (row.duplicate) throw new WorkspaceValidationError('DUPLICATE_LINK');
    if (row.trait_name === verifierName) throw new WorkspaceValidationError('INVALID_EDGE');
    if (row.trait_name) requireValid(verifyWorkspaceRecord(row.trait_name, row.data_jsonb, spec.data));
  }
}

// Strict preparation already holds the tenant sequence and Goal endpoint locks.
// Compare the complete set, including links created since confirmation opened.
export async function lockGoalRemoval(db: Client, tenant: string, input: Record<string, unknown>) {
  const expected = incidentLinks.parse(input.incident_links);
  const revisions = new Map(expected.map(link => [link.edge_id, link.revision]));
  const { rows } = await db.query<GoalMember | GoalLink>(
    `SELECT ${edgeFields} FROM edges l WHERE tenant_id=$1 AND scope_id=$2 AND (
       (relation_type='goal_member' AND source_id=$3 AND target_id=$4)
       OR (relation_type='goal_link' AND $4::uuid IN (source_id,target_id)))
     ORDER BY edge_id FOR UPDATE`,
    [tenant, input.scope, input.source_id, input.target_id],
  );
  const member = rows.find(row => row.relation_type === 'goal_member');
  const links = rows.filter(row => row.relation_type === 'goal_link');
  if (!member || member.revision !== input.base_revision || links.length !== expected.length ||
      links.some(link => !link.edge_id || revisions.get(link.edge_id) !== link.revision))
    throw new ActionConflictError('Goal membership or connectors changed. Reload the Goal.');
  return links;
}

async function validateGoalWrite(
  db: Client,
  auth: ActionAuthContext,
  source: string,
  target: string,
  input: Record<string, unknown>,
  deleting: boolean,
) {
  const scope = String(input.scope);
  const member = input.relation_type === 'goal_member';
  const goal = scope.slice(7);
  if (!scope.startsWith('entity:') || source === target || (member && source !== goal))
    throw new WorkspaceValidationError('INVALID_EDGE');
  await requireGoal(db, auth, goal);
  if (deleting) {
    if (
      member && input.incident_links === undefined &&
      (
        await db.query(
          `SELECT FROM edges WHERE tenant_id=$1 AND scope_id=$2 AND relation_type='goal_link'
       AND $3::uuid IN (source_id,target_id) LIMIT 1`,
          [auth.tenantId, scope, target],
        )
      ).rowCount
    )
      throw new WorkspaceValidationError('INCIDENT_LINK');
    return;
  }
  const edge = {
    source_id: source,
    target_id: target,
    relation_type: input.relation_type,
    scope,
    sort_order: input.sort_order,
    props: input.props,
  };
  if (!member) {
    const { rows } = await db.query<GoalMember>(
      `${members} SELECT * FROM members WHERE target_id=ANY($4::uuid[])`,
      [...permissions(auth), goal, [source, target]],
    );
    requireValid(
      validateGoalEdge(
        goal,
        edge,
        rows.filter((r) => GoalEdge.safeParse(r).success),
      ),
    );
    return;
  }
  requireValid(validateGoalEdge(goal, edge));
  // Include hidden paths in the integrity check. UNION visits each UUID once.
  // Fail closed above the traversal bound without returning any path details.
  const cycle = await db.query(
    `WITH RECURSIVE descendants(id) AS (
       SELECT $2::uuid UNION
       SELECT l.target_id FROM descendants d JOIN edges l ON l.source_id=d.id
       WHERE l.tenant_id=$1 AND l.relation_type='goal_member' AND l.scope_entity_id=l.source_id
     ) SELECT count(*)>4096 OR bool_or(id=$3::uuid) AS blocked
       FROM (SELECT id FROM descendants LIMIT 4097) bounded`,
    [auth.tenantId, target, goal],
  );
  if (cycle.rows[0].blocked) throw new WorkspaceValidationError('GOAL_CYCLE');
}

export async function validateWorkspaceWrite(
  db: Client,
  auth: ActionAuthContext,
  input: Record<string, unknown>,
  existing: boolean,
  deleting: boolean,
) {
  if (deleting && input.entity_id && !input.trait_name) {
    // An archived Goal would otherwise leave its scope on all its members.
    const scoped = await db.query(
      `SELECT FROM edges WHERE tenant_id=$1 AND scope_entity_id=$2
         AND relation_type IN ('goal_member','goal_link') LIMIT 1`,
      [auth.tenantId, input.entity_id],
    );
    if (scoped.rowCount) throw new WorkspaceValidationError('RECORD_IN_USE');
  }
  if (!isWorkspaceTrait(input.trait_name) && !isWorkspaceEdge(input.relation_type)) return;
  if (existing && !(Number(input.base_revision) > 0))
    throw new WorkspaceValidationError('BASE_REVISION_REQUIRED');
  if (input.is_secret) throw new WorkspaceValidationError('INVALID_VISIBILITY');
  if (isWorkspaceTrait(input.trait_name)) return validateTrait(db, auth, input, input.trait_name, deleting);
  const validate = input.relation_type === 'verified_by' ? validateVerifierLink : validateGoalWrite;
  return validate(
    db,
    auth,
    String(input.source_id).toLowerCase(),
    String(input.target_id).toLowerCase(),
    input,
    deleting,
  );
}
