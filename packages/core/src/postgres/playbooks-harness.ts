import { harnessAdapter as adapter, canonicalJson, type PlaybookRequest, type Plan } from '../index.ts';
import { requireMatch, type LibraryGraph } from './library-graph.ts';
import { compileHarness, fingerprint, unavailable } from './playbooks-projection.ts';
import { appendStep, invalid, trace } from './playbooks-trace.ts';
import { lockSequence } from './sync-write.ts';

type Request = Extract<PlaybookRequest, { name: 'skill_deployment_step' }>['input'];
type Review = Extract<PlaybookRequest, { name: 'authorize_skill_deployment' }>['input'];
const actionName = 'skill_deployment_step';

// References carry no authority. Recover the original compiler input set from
// the verified job, including resources no longer reachable from the live root.
async function priorRelease(g: LibraryGraph, i: Review, ref: Request['next']) {
  const row = (
    await g.db.query(
      `SELECT response_json->>'run_id' run FROM action_operations
 WHERE tenant_id=$1 AND operation_id=$2 AND action_name=$3 AND response_json->>'status'='ready'`,
      [g.tenant, ref.operation_id, actionName],
    )
  ).rows[0];
  if (!row?.run) unavailable();
  const t = await trace(g, row.run);
  const h = t.plan.harness;
  if (
    !t.valid ||
    !t.owned ||
    t.state !== 'ready' ||
    t.plan.book !== i.skill_id ||
    t.plan.scope !== i.scope ||
    t.plan.operation !== ref.operation_id ||
    !h ||
    h.release !== (await fingerprint(ref))
  )
    unavailable();
  return { ...h, dependencies: t.plan.dependencies };
}
async function releases(g: LibraryGraph, i: Review) {
  const installed = i.installed && (await priorRelease(g, i, i.installed));
  const recovery = i.recovery && (await priorRelease(g, i, i.recovery));
  if (recovery && (installed?.previous !== recovery.release || installed.binding !== recovery.binding))
    unavailable();
  return { installed, recovery };
}
export async function reviewHarness(g: LibraryGraph, i: Review) {
  await releases(g, i);
  return (await compileHarness(g, i.skill_id, i.scope)).live;
}

// The reviewed adapter is fixed in code. Its binding IDs identify the manual
// request, skill input and configured harness, never user-editable graph code.
async function resolve(g: LibraryGraph, i: Request, run: string, policy: string): Promise<Plan> {
  const { installed, recovery } = await releases(g, i);
  const { live, dependencies } = await compileHarness(g, i.skill_id, i.scope);
  if (
    live.source_revision !== i.source_revision ||
    i.operation_id !== i.next.operation_id ||
    !!recovery !== (i.verb === 'rollback') ||
    (installed && installed.binding !== i.binding)
  )
    unavailable();
  const expected = i.recovery ?? live;
  for (const key of ['digest', 'source_revision', 'lineage'] as const)
    requireMatch(expected[key], i.next[key]);
  const harness = {
    verb: i.verb,
    binding: i.binding,
    release: await fingerprint(i.next),
    previous: recovery ? recovery.previous : (installed?.release ?? null),
  };
  return {
    run,
    operation: g.operation,
    scope: i.scope,
    book: i.skill_id,
    graph: i.source_revision,
    policy,
    executor: adapter,
    sensor: i.skill_id,
    trigger: i.operation_id,
    feed: i.skill_id,
    binding: adapter,
    event: 'deploy',
    rules: [{ edge: adapter, guard: 'always', priority: 0 }],
    quota: 0,
    dependencies: recovery?.dependencies ?? dependencies,
    harness,
  };
}

export async function harnessStep(g: LibraryGraph, i: Request, reserve: boolean) {
  const { step, ...request } = i;
  const payloadSha256 = await fingerprint([
    g.auth.actorId,
    g.auth.connection.id,
    g.auth.credentialEpoch,
    request,
  ]);
  const op = await g.store.lockOperation(g.tenant, g.operation);
  await lockSequence(g.db, g.tenant);
  if (op) {
    requireMatch(op.actionName, actionName);
    requireMatch(op.payloadSha256, payloadSha256);
  }
  const operation_id = g.operation;
  if (!op) {
    if (step === 'failure') {
      const response = { run_id: null, operation_id, status: 'failed' };
      await g.store.saveOperation(g.auth, operation_id, { actionName, payloadSha256, response });
      return response;
    }
    if (!reserve || step !== 'dispatch') invalid();
    const latest = (
      await g.db.query(
        `SELECT state,runtime_plan->'harness'->>'release' release FROM source_jobs
 WHERE tenant_id=$1 AND kind='harness' AND runtime_plan->'harness'->>'binding'=$2 AND state<>'failed'
 ORDER BY created_at DESC, job_id DESC LIMIT 1`,
        [g.tenant, i.binding],
      )
    ).rows[0];
    if (latest?.state === 'pending' || latest?.release !== (i.installed && (await fingerprint(i.installed))))
      invalid();
    const run_id = await g.job(i.skill_id, operation_id, 'harness');
    await g.db.query('UPDATE source_jobs SET created_at=clock_timestamp() WHERE tenant_id=$1 AND job_id=$2', [
      g.tenant,
      run_id,
    ]);
    const plan = await resolve(g, i, run_id, payloadSha256);
    await appendStep(g, plan, 'intent');
    await g.store.saveOperation(g.auth, operation_id, {
      actionName,
      payloadSha256,
      response: { operation_id, run_id, status: 'pending' },
    });
    return;
  }
  if (reserve) return;
  const run_id = op.response.run_id;
  if (!run_id && step === 'failure' && op.response.status === 'failed') return op.response;
  const t = await trace(g, String(run_id));
  if (
    !t.valid ||
    !t.owned ||
    !t.plan.harness ||
    t.plan.policy !== payloadSha256 ||
    t.plan.operation !== operation_id ||
    t.state !== op.response.status
  )
    invalid();
  if (step === 'dispatch') {
    if (
      t.steps.at(-1)?.result !== 'intent' ||
      canonicalJson(t.plan) !== canonicalJson(await resolve(g, i, t.plan.run, payloadSha256))
    )
      invalid();
    await appendStep(g, t.plan, 'dispatch');
    return op.response;
  }
  const status = step === 'success' ? 'ready' : 'failed';
  if (t.state === status) return op.response;
  if (t.state !== 'pending') invalid();
  // Reconcile what already happened, never dispatch again. Revalidate pinned
  // dependencies via trace even when the live graph has since moved on.
  if (step === 'success') await releases(g, i);
  await appendStep(g, t.plan, step);
  const response = { operation_id, run_id, status };
  await g.db.query('UPDATE source_jobs SET state=$3 WHERE tenant_id=$1 AND job_id=$2', [
    g.tenant,
    run_id,
    status,
  ]);
  await g.db.query(
    'UPDATE action_operations SET response_json=$3,sync_seq=$4 WHERE tenant_id=$1 AND operation_id=$2',
    [g.tenant, operation_id, response, g.store.syncSeq],
  );
  return response;
}
