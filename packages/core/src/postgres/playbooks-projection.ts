import { z } from 'zod';
import {
  ActionNotFoundError,
  canonicalJson,
  compileView,
  parseScopeKey,
  sha256Hex,
  validateAgainstJsonSchema,
  type ViewGraph,
} from '../index.ts';
import { skillBundle } from '../skill.ts';
import { sourceText } from './container-text.ts';
import { visibility, type LibraryGraph } from './library-graph.ts';

export function unavailable(): never {
  throw new ActionNotFoundError();
}
export const fingerprint = (data: unknown) => sha256Hex(canonicalJson(data));
type Link = {
  edge_id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  scope: string;
  props: Record<string, unknown>;
  revision: string;
  sort_order: number;
};
type Field = {
  entity_id: string;
  trait_name: string;
  scope: string;
  data: unknown;
  revision: string;
  schema_version: number;
  active_version: number;
  managed: boolean;
  schema: unknown;
};

// Called under the tenant sequence lock. Resolve the complete input set, including
// rejected candidates. A filtered list alone cannot distinguish hidden from absent.
export async function allowedInputs(g: LibraryGraph, ids: string[]) {
  if (!ids.length) return;
  const rows = (
    await g.db.query(
      visibility(false, true) +
        ` SELECT e.entity_id,e.revision,s.projected_revision
 FROM entities e LEFT JOIN text_projection_state s USING(tenant_id,entity_id)
 WHERE e.tenant_id=$1 AND e.entity_id=ANY($3::uuid[])
 AND NOT EXISTS(SELECT FROM denied WHERE id=e.entity_id)
 AND NOT EXISTS(SELECT FROM entity_text_spans m LEFT JOIN entities n ON n.tenant_id=m.tenant_id AND n.entity_id=m.span_entity_id
 WHERE m.tenant_id=e.tenant_id AND m.entity_id=e.entity_id AND
 (m.is_secret OR m.label='#secret' OR n.is_secret OR n.deleted_at IS NOT NULL OR EXISTS(SELECT FROM denied WHERE id=m.span_entity_id)))
 ORDER BY e.entity_id`,
      [...g.permissions, ids],
    )
  ).rows;
  if (rows.length !== new Set(ids).size) unavailable();
  return rows;
}
export class Projection {
  readonly g: LibraryGraph;
  readonly scope: string;
  readonly scopes: string[];
  readonly ids = new Set<string>();
  readonly revisions: unknown[] = [];
  readonly topology: unknown[] = [];
  constructor(g: LibraryGraph, scope: string) {
    this.g = g;
    this.scope = scope;
    this.scopes = scope === 'global' ? ['global'] : ['global', scope];
  }
  async include(...ids: string[]) {
    const context = parseScopeKey(this.scope)?.entityId;
    if (context) ids.push(context);
    const fresh = [...new Set(ids)].filter((id) => !this.ids.has(id));
    if (!fresh.length) return;
    if (this.ids.size + fresh.length > 200) unavailable();
    this.revisions.push(await allowedInputs(this.g, fresh));
    for (const id of fresh) this.ids.add(id);
  }
  async links(ids: string[], relations: string[], incoming = false) {
    if (!ids.length) return [];
    await this.include(...ids);
    const { rows } = await this.g.db.query<Link>(
      `SELECT edge_id,source_id,target_id,relation_type,props_jsonb props,scope_id scope,revision,sort_order
 FROM edges WHERE tenant_id=$1 AND ${incoming ? 'target_id' : 'source_id'}=ANY($2::uuid[]) AND relation_type=ANY($3::text[]) AND scope_id=ANY($4::text[])
 ORDER BY sort_order,edge_id LIMIT 129`,
      [this.g.tenant, ids, relations, this.scopes],
    );
    if (rows.length > 128) unavailable();
    await this.include(...rows.flatMap((r) => [r.source_id, r.target_id]));
    this.revisions.push(rows);
    this.topology.push(rows.map((r) => [r.edge_id, r.source_id, r.target_id, r.scope, r.relation_type]));
    return rows.filter(
      (r) =>
        r.scope === this.scope ||
        !rows.some(
          (x) =>
            x.scope === this.scope &&
            x.source_id === r.source_id &&
            x.target_id === r.target_id &&
            x.relation_type === r.relation_type,
        ),
    );
  }
  async fields(ids: string[]) {
    if (!ids.length) return [];
    await this.include(...ids);
    const { rows } = await this.g.db.query<Field>(
      `SELECT entity_id,t.trait_name,scope_key scope,data_jsonb data,revision,schema_version,active_version,
 m.trait_name IS NOT NULL managed,v.schema_jsonb schema FROM traits t JOIN trait_schemas s USING(tenant_id,trait_name)
 JOIN trait_schema_versions v ON v.tenant_id=t.tenant_id AND v.trait_name=t.trait_name AND v.version=s.active_version
 LEFT JOIN managed_trait_schemas m ON m.tenant_id=t.tenant_id AND m.trait_name=t.trait_name
 WHERE t.tenant_id=$1 AND entity_id=ANY($2::uuid[]) AND scope_key=ANY($3::text[])
 AND t.trait_name NOT IN ('#health','#runtime-fact','#delivery') ORDER BY entity_id,t.trait_name,array_position($3,scope_key) LIMIT 513`,
      [this.g.tenant, ids, this.scopes],
    );
    if (rows.length > 512) unavailable();
    for (const r of rows) if (!r.managed && !validateAgainstJsonSchema(r.schema, r.data).valid) unavailable();
    this.revisions.push(rows.map(({ schema, ...f }) => f));
    this.topology.push(rows.map((f) => [f.entity_id, f.trait_name, f.scope]));
    return rows;
  }
  async view(id: string, override?: { runner: string; quota: number; policy: string }) {
    await this.include(id);
    // Check raw slot cardinality first. A hidden endpoint must not silently
    // remove a required selection or reveal a lower-priority fallback.
    const refs = (
      await this.g.db.query(
        `SELECT target_entity_id FROM resolver_slots
 WHERE tenant_id=$1 AND container_id=$2 AND scope_id=ANY($3::text[]) LIMIT 33`,
        [this.g.tenant, id, this.scopes],
      )
    ).rows;
    if (refs.length > 32) unavailable();
    await this.include(...refs.flatMap((r) => (r.target_entity_id ? [r.target_entity_id] : [])));
    const slots = await this.g.store.edges.slots(
      { ...this.g.auth, scopes: ['graph:read'] },
      [id],
      this.scopes,
    );
    if (slots.length !== refs.length) unavailable();
    this.revisions.push(slots);
    this.topology.push(slots.map((s) => [s.slot_key, s.target_entity_id, s.scope]));
    if (override) {
      const effective = slots.filter(
        (s) =>
          s.scope === this.scope || !slots.some((x) => x.scope === this.scope && x.slot_key === s.slot_key),
      );
      if (!effective.length || effective.some((s) => s.target_entity_id !== override.policy)) unavailable();
    }
    const policies = [...new Set(slots.flatMap((s) => (s.target_entity_id ? [s.target_entity_id] : [])))];
    await this.fields(policies);
    const edges = await this.links(policies, ['runner_candidate']);
    if (override && !edges.some((e) => e.source_id === override.policy && e.target_id === override.runner))
      unavailable();
    const runners = [...new Set(edges.map((e) => e.target_id))];
    const fields = await this.fields(runners);
    if (
      override &&
      !fields.some(
        (f) =>
          f.entity_id === override.runner && f.trait_name === 'runner.quota' && typeof f.data === 'number',
      )
    )
      unavailable();
    const graph: ViewGraph = {
      entities: [...this.ids].map((entity_id) => ({ entity_id, is_secret: false })),
      slots,
      edges: edges.map((e) => ({ ...e, is_secret: false })),
      traits: fields
        .filter((f) => !f.managed)
        .map((f) => ({
          ...f,
          is_secret: false,
          data:
            override && f.entity_id === override.runner && f.trait_name === 'runner.quota'
              ? override.quota
              : f.data,
        })),
    };
    const view = compileView(graph, id, { scopes: this.scopes, streamer_mode: true });
    if (!view || view.slots.some((s) => s.status !== 'resolved')) unavailable();
    return view;
  }
  async text(id: string) {
    const anchor = (
      await this.g.db.query(
        'SELECT entity_id FROM entity_text_spans WHERE tenant_id=$1 AND span_entity_id=$2',
        [this.g.tenant, id],
      )
    ).rows[0];
    if (anchor) await this.include(anchor.entity_id);
    const data = await sourceText(this.g.db, { ...this.g.auth, scopes: ['graph:read'] }, id);
    if (data) {
      if (data.privateParent || data.excluded || data.spans.some((s) => s.is_secret)) unavailable();
      return data.plain_text;
    }
    const doc = (
      await this.g.db.query(
        "SELECT item->>'text' body FROM source_documents WHERE tenant_id=$1 AND entity_id=$2 AND kind='text' AND active",
        [this.g.tenant, id],
      )
    ).rows[0];
    return doc?.body as string | undefined;
  }
}
export async function compileSkill(g: LibraryGraph, id: string, scope: string) {
  const p = new Projection(g, scope);
  let count = 0,
    bytes = 0,
    metadata: unknown;
  const resources: { relative_path: string; content: string }[] = [];
  async function visit(node: string, path: string[], resource: boolean): Promise<string> {
    if (path.length >= 8 || path.includes(node) || ++count > 128) unavailable();
    const fields = await p.fields([node]);
    const field = (name: string) => fields.findLast((f) => f.trait_name === name && !f.managed)?.data;
    if (!path.length) metadata = field('#skill');
    else if (field('#skill') !== undefined) unavailable();
    const links = await p.links([node], ['includes', 'transcludes', 'has_resource']);
    const parts: string[] = [];
    const text = await p.text(node);
    const inline = field('skill.content');
    if (text !== undefined && inline !== undefined) unavailable();
    const own = text ?? inline;
    if (own !== undefined) parts.push(z.string().max(262144).parse(own));
    const view = await p.view(node);
    for (const s of view.slots) parts.push(z.string().min(1).parse(s.instructions));
    for (const l of links) {
      if (l.relation_type === 'has_resource') {
        if (path.length || resources.length >= 64) unavailable();
        const { relative_path } = z.strictObject({ relative_path: z.string() }).parse(l.props);
        resources.push({ relative_path, content: await visit(l.target_id, [node], true) });
      } else {
        if (Object.keys(l.props).length) unavailable();
        parts.push(await visit(l.target_id, [...path, node], resource));
      }
    }
    if (!parts.length) unavailable();
    const result = parts.join('\n\n');
    bytes += new TextEncoder().encode(result).length;
    if ((!resource && !result.trim()) || bytes > 2097152) unavailable();
    return result;
  }
  const body = await visit(id, [], false);
  const bundle = await skillBundle(metadata, body, resources);
  return { bundle, projection: p };
}
export async function compileHarness(g: LibraryGraph, id: string, scope: string) {
  const { bundle, projection: p } = await compileSkill(g, id, scope);
  // Keep indirect contributors pinned even after the corresponding source
  // link disappears. A later permission check must still cover those IDs.
  const ancestors = await g.db.query<{ id: string }>(
    visibility(false, true) +
      `,
    ancestors(id) AS (
      SELECT unnest($3::uuid[])
      UNION SELECT d.parent FROM dependencies d JOIN ancestors a ON a.id=d.child WHERE d.parent IS NOT NULL
    ) SELECT id FROM ancestors ORDER BY id LIMIT 201`,
    [...g.permissions, [...p.ids]],
  );
  await p.include(...ancestors.rows.map((r) => r.id));
  const dependencies = [...p.ids].sort();
  const lineage = await fingerprint([
    g.tenant,
    g.auth.actorId,
    g.auth.connection.id,
    g.auth.credentialEpoch,
    id,
    scope,
    'harness',
    dependencies,
    p.topology,
  ]);
  return {
    dependencies,
    live: { ...bundle, lineage, source_revision: await fingerprint([lineage, p.revisions, bundle.digest]) },
  };
}
