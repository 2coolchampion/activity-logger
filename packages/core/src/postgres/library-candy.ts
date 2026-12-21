import { trace } from './playbooks-trace.ts';
import { pinCandy } from './playbooks-candy.ts';
import {
  ActionForbiddenError,
  ActionNotFoundError,
  ActionValidationError,
  initialCandy,
  stepCandy,
  type CandyPolicy,
  type CandyState,
  type LibraryProvider,
  sanitizeCandySvg,
  sha256Hex,
} from '../index.ts';
import { permitted, conflict, requireMatch, type LibraryGraph, type Document } from './library-graph.ts';

interface Book extends CandyState {
  entity_id: string;
  revision: number;
  sensor: string;
  spent_micros: number;
}
export async function book(g: LibraryGraph) {
  const row = (
    await g.db.query<{ state: Book; policy: CandyPolicy }>(
      `SELECT b.data_jsonb state,p.data_jsonb policy
    FROM traits b JOIN traits p USING(tenant_id,entity_id) JOIN managed_trait_schemas m
      ON m.tenant_id=b.tenant_id AND m.trait_name=b.trait_name
    WHERE b.tenant_id=$1 AND b.trait_name='#playbook' AND p.trait_name='#policy' AND b.scope_key='global' AND p.scope_key='global' AND b.data_jsonb ? 'active_model_id'`,
      [g.tenant],
    )
  ).rows[0];
  if (row) {
    // The Candy-specific interpreter accepts only this reviewed adapter.
    // Graph edits can disable a transition, never substitute executable code.
    const transitions = await g.db.query(
      `SELECT 1 FROM edges WHERE tenant_id=$1
      AND source_id=$2 AND target_id=$3 AND relation_type='transition' AND scope_id='global'
      AND NOT is_secret AND props_jsonb @> '{"event":"candidate","guard":"genai-v1beta","priority":0}'`,
      [g.tenant, row.state.entity_id, row.state.sensor],
    );
    if (!transitions.rowCount) throw new ActionForbiddenError();
    await g.allowed(row.state.entity_id);
    await g.allowed(row.state.sensor);
  }
  return row;
}
export async function audit(g: LibraryGraph, state: Book, event: string, model: string) {
  const log = await g.create();
  await g.trait(log, '#run-log', { event, model, at: new Date().toISOString() });
  await g.edge(state.entity_id, log, 'has_resource', 0, { event, guard: 'audit', priority: 0 });
  await g.trait(state.entity_id, '#playbook', { ...state });
  await g.trait(state.entity_id, '#health', { health: state.health });
}
export async function requireAdmin(p: LibraryProvider, g: LibraryGraph) {
  if (!(await p.admin?.(g.auth))) throw new ActionForbiddenError();
}
export async function control(
  g: LibraryGraph,
  p: LibraryProvider,
  name: string,
  input: { base_revision?: number; policy?: CandyPolicy; candidate?: string },
) {
  let current = await book(g);
  if (name === 'candy_status') {
    if (!current) throw new ActionNotFoundError();
    const { entity_id, revision, health, previous_model_id, active_model_id, candidate, spent_micros } =
      current.state;
    const { rows } = await g.db.query(
      permitted +
        ` SELECT t.data_jsonb FROM traits t JOIN edges e
      ON t.tenant_id=e.tenant_id AND t.entity_id=e.target_id JOIN entities n ON n.tenant_id=t.tenant_id AND n.entity_id=t.entity_id
      WHERE e.tenant_id=$1 AND e.source_id=$3 AND e.relation_type='has_resource' AND t.trait_name='#run-log'
      AND NOT t.is_secret AND NOT e.is_secret AND NOT n.is_secret AND n.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM denied WHERE id=t.entity_id)
      ORDER BY t.created_at DESC LIMIT 50`,
      [...g.permissions, entity_id],
    );
    let visibleHealth = health;
    if (health === 'pending' && (await p.playbooksEnabled?.(g.auth))) {
      const pending = (
        await g.db.query(
          `SELECT job_id,created_at FROM source_jobs WHERE tenant_id=$1 AND entity_id=$2
       AND generation=$3 AND kind='canary' AND runtime_plan IS NOT NULL`,
          [g.tenant, entity_id, current.state.trial],
        )
      ).rows[0];
      if (
        !pending ||
        Date.now() - pending.created_at.getTime() > 300000 ||
        !(await trace(g, pending.job_id)).valid
      )
        visibleHealth = 'failed';
    }
    return {
      entity_id,
      revision,
      health: visibleHealth,
      previous_model_id,
      active_model_id,
      candidate,
      spent_micros,
      audit: rows.map((r) => r.data_jsonb),
    };
  }
  await requireAdmin(p, g);
  requireMatch(input.base_revision, current?.state.revision ?? 0);
  if (!current) {
    if (!input.policy) throw new ActionNotFoundError();
    const entity_id = await g.create(),
      sensor = await g.create();
    current = {
      state: { ...initialCandy, entity_id, sensor, revision: 1, spent_micros: 0 },
      policy: input.policy,
    };
    for (const [priority, relation] of [
      'transition',
      'triggers',
      'feeds',
      'executed_by',
      'has_resource',
    ].entries()) {
      const reverse = relation === 'triggers' || relation === 'feeds';
      await g.edge(reverse ? sensor : entity_id, reverse ? entity_id : sensor, relation, priority, {
        priority,
        event: 'candidate',
        guard: 'genai-v1beta',
      });
    }
    await g.trait(sensor, '#sensor', { adapter: 'genai-v1beta' });
  } else {
    current.state.revision = await g.advance(current.state.entity_id, current.state.revision);
  }
  let { state, policy } = current;
  let job_id: string | undefined;
  if (input.policy) {
    state = { ...state, trial: null, candidate: null, health: 'ready' };
    await g.trait(state.entity_id, '#policy', { ...input.policy });
  } else if (input.candidate) {
    const trial = crypto.randomUUID();
    const next = stepCandy(state, { type: 'propose', model: input.candidate, trial });
    if (next === state) conflict();
    state = { ...state, ...next };
    job_id = await reserve(g, p, state, policy, state.entity_id, trial, input.candidate);
    await g.trait(state.sensor, '#sensor', { adapter: 'genai-v1beta', candidate: input.candidate }, 'candy');
  } else {
    const next = stepCandy(state, { type: 'rollback' });
    if (next === state) conflict();
    state = { ...state, ...next };
  }
  await audit(g, state, name, state.candidate ?? state.active_model_id);
  if (job_id) await pinCandy(g, p, job_id);
  return { entity_id: state.entity_id, revision: state.revision, status: state.health, job_id };
}
async function reserve(
  g: LibraryGraph,
  p: LibraryProvider,
  state: Book,
  policy: CandyPolicy,
  id: string,
  generation: string,
  model: string,
  documentRevision?: number,
) {
  if (!p.generate || !(await p.consent?.(g.auth))) throw new ActionForbiddenError();
  if (state.spent_micros + policy.max_cost_micros > policy.budget_micros) conflict();
  // Charge the full cap before dispatch. Unknown/abandoned calls stay charged.
  state.spent_micros += policy.max_cost_micros;
  await g.trait(state.entity_id, '#playbook', { ...state });
  return g.job(
    id,
    generation,
    id === state.entity_id ? 'canary' : 'generate',
    model,
    state.revision,
    policy.max_cost_micros,
    documentRevision,
  );
}
interface Manual {
  catalog?: string;
  svg?: string;
  material?: string;
  image_id?: string;
  unlock?: boolean;
}
export async function changeCandy(
  g: LibraryGraph,
  p: LibraryProvider,
  doc: Document,
  input: Manual,
  generate: boolean,
) {
  const { item, entity_id } = doc;
  const current = item.candy ?? { locked: false, private_asset: false };
  let job_id: string | undefined;
  if (generate) {
    if (current.locked) conflict();
    const config = await book(g);
    if (!config) throw new ActionNotFoundError();
    job_id = await reserve(
      g,
      p,
      config.state,
      config.policy,
      entity_id,
      doc.generation,
      config.state.active_model_id,
      item.revision + 1,
    );
  } else {
    const shapes = [input.catalog, input.svg, input.image_id].filter((x) => x !== undefined).length;
    if (shapes > 1 || (shapes && input.unlock) || (!shapes && !input.material && !input.unlock))
      throw new ActionValidationError();
    if (shapes) doc.candy_asset = null;
    item.candy = {
      ...(shapes ? { locked: true, private_asset: false, catalog: input.catalog } : current),
      material: input.material ?? current.material,
    };
    if (input.unlock) item.candy.locked = false;
    if (input.svg !== undefined) {
      const svg = sanitizeCandySvg(input.svg);
      if (new TextEncoder().encode(svg).length <= 8192) item.candy.svg = svg;
      else {
        if (!p.storeSvg || !g.auth.scopes.includes('media:write')) throw new ActionForbiddenError();
        doc.candy_asset = { tenantId: g.tenant, sha256: await sha256Hex(svg), mime: 'image/svg+xml' };
        await p.storeSvg(doc.candy_asset, svg);
        item.candy.private_asset = true;
      }
    }
    if (input.image_id) {
      const source = await g.document(input.image_id);
      if (source.item.kind !== 'image' || !source.digest || !source.mime) throw new ActionValidationError();
      doc.candy_asset = {
        tenantId: g.tenant,
        sha256: source.digest,
        mime: source.mime,
        source: source.entity_id,
      };
      item.candy.private_asset = true;
    }
    await g.trait(entity_id, '#candy', item.candy);
  }
  item.revision = await g.advance(entity_id, item.revision);
  await g.save(doc);
  if (job_id) await pinCandy(g, p, job_id);
  return { entity_id, revision: item.revision, status: job_id ? 'pending' : 'ready', job_id };
}
