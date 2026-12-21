import {
  ActionForbiddenError,
  canonicalJson,
  generatedImage,
  type LibraryProvider,
  type Plan,
} from '../index.ts';
import type { LibraryGraph } from './library-graph.ts';
import { allowedInputs, fingerprint } from './playbooks-projection.ts';
import { appendStep, gate, invalid, trace } from './playbooks-trace.ts';

export async function candyGate(g: LibraryGraph, p: LibraryProvider) {
  await gate(g, p);
  if (!g.auth.scopes.includes('media:write') || !(await p.admin?.(g.auth)) || !(await p.consent?.(g.auth)))
    throw new ActionForbiddenError();
}
async function candyPlan(g: LibraryGraph, run: string, operation: string): Promise<Plan> {
  const job = (
    await g.db.query(
      `SELECT j.entity_id,j.kind,j.generation,j.model,j.policy_revision,j.reserved,j.created_at,b.entity_id book,
 b.data_jsonb state,t.data_jsonb policy,t.revision,t.schema_version,s.data_jsonb sensor,s.revision sensor_revision
 FROM source_jobs j JOIN traits b ON j.tenant_id=b.tenant_id AND b.trait_name='#playbook' AND b.scope_key='global'
 JOIN traits t ON t.tenant_id=b.tenant_id AND t.entity_id=b.entity_id AND t.trait_name='#policy' AND t.scope_key='global'
 JOIN traits s ON s.tenant_id=b.tenant_id AND s.entity_id::text=b.data_jsonb->>'sensor' AND s.trait_name='#sensor' AND s.scope_key='global'
 WHERE j.tenant_id=$1 AND j.job_id=$2 AND j.kind IN ('canary','generate')`,
      [g.tenant, run],
    )
  ).rows[0];
  if (
    !job ||
    job.sensor.adapter !== 'genai-v1beta' ||
    Number(job.reserved) !== job.policy.max_cost_micros ||
    job.state.revision !== Number(job.policy_revision) ||
    (job.kind === 'canary' && (job.sensor.candidate !== job.model || job.generation !== job.state.trial))
  )
    invalid();
  const {
    book,
    policy,
    state: { sensor },
  } = job;
  const dependencies = [...new Set<string>([book, sensor, job.entity_id])].sort();
  const versions = await allowedInputs(g, dependencies);
  const { rows } = await g.db.query(
    `SELECT edge_id,source_id,target_id,relation_type,props_jsonb,revision FROM edges WHERE tenant_id=$1 AND scope_id='global'
 AND ((target_id=$2 AND relation_type IN ('triggers','feeds')) OR
 (source_id=$2 AND (relation_type IN ('transition','executed_by') OR (relation_type='has_resource' AND target_id=$3))))
 ORDER BY relation_type LIMIT 6`,
    [g.tenant, book, sensor],
  );
  const names = ['transition', 'triggers', 'feeds', 'executed_by', 'has_resource'];
  if (rows.length !== names.length) invalid();
  const ids = names.map((name, priority) => {
    const row = rows.find((r) => r.relation_type === name);
    const reverse = name === 'triggers' || name === 'feeds';
    if (
      !row ||
      row.source_id !== (reverse ? sensor : book) ||
      row.target_id !== (reverse ? book : sensor) ||
      canonicalJson(row.props_jsonb) !==
        canonicalJson({ priority, event: 'candidate', guard: 'genai-v1beta' })
    )
      invalid();
    return String(row.edge_id);
  });
  const { max_cost_micros, max_latency_ms, min_quality } = policy;
  return {
    run,
    operation,
    scope: 'global',
    book,
    sensor,
    executor: sensor,
    trigger: ids[1]!,
    feed: ids[2]!,
    binding: ids[3]!,
    rules: [{ edge: ids[0]!, priority: 0, guard: 'genai-v1beta' }],
    quota: 0,
    dependencies,
    event: job.kind === 'canary' ? 'candidate' : 'generate',
    graph: await fingerprint([versions, rows, job.sensor_revision, job.generation, job.policy_revision]),
    policy: await fingerprint([policy, job.revision, job.schema_version]),
    limits: {
      max_cost_micros,
      max_latency_ms,
      min_quality,
      model: job.model,
      trial: job.generation,
      expires: job.created_at.getTime() + 300000,
    },
  };
}
export async function pinCandy(g: LibraryGraph, p: LibraryProvider, run: string) {
  if (!(await p.playbooksEnabled?.(g.auth))) return;
  await candyGate(g, p);
  await appendStep(g, await candyPlan(g, run, g.operation), 'intent');
  await candyGate(g, p);
}
export async function checkCandy(
  g: LibraryGraph,
  p: LibraryProvider,
  job: { job_id: string; runtime_plan?: unknown },
  claim: boolean,
) {
  if (!job.runtime_plan) {
    if (await p.playbooksEnabled?.(g.auth)) invalid();
    return;
  }
  await candyGate(g, p);
  const { plan, steps, valid, owned } = await trace(g, job.job_id);
  if (
    !valid ||
    !owned ||
    steps.at(-1)?.result !== (claim ? 'intent' : 'dispatch') ||
    canonicalJson(plan) !== canonicalJson(await candyPlan(g, job.job_id, plan.operation))
  )
    invalid();
  if (claim) await appendStep(g, plan, 'dispatch');
  return plan;
}
export async function finishCandy(g: LibraryGraph, plan: Plan, failed: boolean, result: unknown) {
  if (failed) return appendStep(g, plan, 'failure');
  const { sha256: _, ...metrics } = generatedImage.parse(result);
  await appendStep(g, plan, 'canary', {
    ...metrics,
    trial: plan.limits!.trial,
    model: plan.limits!.model,
    at: Date.now(),
  });
  await appendStep(g, plan, 'success');
}
