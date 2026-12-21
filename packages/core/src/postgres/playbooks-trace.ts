import { ActionForbiddenError, ActionConflictError, type LibraryProvider } from '../index.ts';
import { nextStep, verifyTrace, runPlan, type Plan, type Step } from '../playbook.ts';
import { allowedInputs, fingerprint, unavailable } from './playbooks-projection.ts';
import type { LibraryGraph } from './library-graph.ts';

export async function gate(g: LibraryGraph, p: LibraryProvider, read = false) {
  const a = g.auth;
  if (
    !p.enabled() ||
    !(await p.playbooksEnabled?.(a)) ||
    (!read && !(await p.canExecutePlaybooks?.(a))) ||
    a.revokedAtMs !== null ||
    (a.expiresAtMs !== null && a.expiresAtMs <= Date.now())
  )
    throw new ActionForbiddenError();
  await g.store.verifyConnectionPolicy(a);
}
export function invalid(): never {
  throw new ActionConflictError('Run evidence invalid.');
}
export async function trace(g: LibraryGraph, run: string) {
  const row = (
    await g.db.query(
      `SELECT runtime_plan,runtime_nodes,runtime_hash,state,actor_id,connection_id,epoch FROM source_jobs WHERE tenant_id=$1 AND job_id=$2`,
      [g.tenant, run],
    )
  ).rows[0];
  if (!row?.runtime_plan) unavailable();
  const plan = runPlan.safeParse(row.runtime_plan).data;
  if (!plan || plan.run !== run) invalid();
  const nodes: string[] = row.runtime_nodes;
  if (!nodes.length || nodes.length > 4) invalid();
  await allowedInputs(g, [...plan.dependencies, ...nodes]);
  const rows = (
    await g.db.query(
      `SELECT t.data_jsonb step,l.data_jsonb label FROM unnest($2::uuid[]) WITH ORDINALITY n(id,i)
 JOIN traits t ON t.tenant_id=$1 AND t.entity_id=n.id AND t.trait_name='#run-step' AND t.scope_key='global'
 JOIN traits l ON l.tenant_id=$1 AND l.entity_id=n.id AND l.trait_name='#run-log' AND l.scope_key='global'
 ORDER BY i`,
      [g.tenant, nodes],
    )
  ).rows;
  const steps: Step[] = rows.map((r) => r.step);
  const terminal = steps.at(-1)?.to;
  const consistent =
    row.state === 'ready'
      ? terminal === 'ready'
      : row.state === 'failed'
        ? terminal === 'failed'
        : terminal !== 'ready' && terminal !== 'failed';
  const valid =
    consistent &&
    steps.length === nodes.length &&
    verifyTrace(plan, steps) &&
    row.runtime_hash === (await fingerprint([plan, nodes, rows]));
  return {
    plan,
    nodes,
    rows,
    steps,
    valid,
    state: String(row.state),
    owned:
      row.actor_id === g.auth.actorId &&
      row.connection_id === g.auth.connection.id &&
      Number(row.epoch) === g.auth.credentialEpoch,
  };
}
export async function appendStep(g: LibraryGraph, plan: Plan, result: Step['result'], proof?: Step['proof']) {
  const prior = result === 'intent' ? undefined : await trace(g, plan.run);
  if (
    prior &&
    (!prior.valid || !prior.owned || (await fingerprint(prior.plan)) !== (await fingerprint(plan)))
  )
    invalid();
  const step = nextStep(plan, prior?.steps ?? [], result, proof);
  if (!step) invalid();
  const node = await g.create();
  const label = {
    event: plan.event + '.' + result,
    model: plan.harness ? 'harness.' + plan.harness.verb : (plan.limits?.model ?? 'runner'),
    at: new Date().toISOString(),
  };
  await g.trait(node, '#run-log', label);
  await g.trait(node, '#run-step', step);
  const nodes = [...(prior?.nodes ?? []), node];
  const hash = await fingerprint([plan, nodes, [...(prior?.rows ?? []), { step, label }]]);
  const updated = await g.db.query(
    `UPDATE source_jobs SET runtime_plan=$3,runtime_nodes=$4,runtime_hash=$5
 WHERE tenant_id=$1 AND job_id=$2 AND cardinality(runtime_nodes)=$6 AND (runtime_plan IS NULL)=($6=0)
 AND actor_id=$7 AND connection_id=$8 AND epoch=$9`,
    [
      g.tenant,
      plan.run,
      plan,
      nodes,
      hash,
      nodes.length - 1,
      g.auth.actorId,
      g.auth.connection.id,
      g.auth.credentialEpoch,
    ],
  );
  if (!updated.rowCount) invalid();
}
