import { z } from 'zod';
import { canonicalJson } from './actions/contract.ts';
import { operation_id } from './actions/entities.ts';
import { scopeKey } from './actions/shared.ts';
const id = z.uuid(),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
export const rule = z.strictObject({
  edge: id,
  priority: z.int32().nonnegative(),
  guard: z.enum(['always', 'available', 'exhausted', 'genai-v1beta']),
});
const limits = z.strictObject({
  model: z.string().max(100),
  trial: id,
  max_latency_ms: z.int().positive(),
  min_quality: z.number().min(0).max(1),
  max_cost_micros: z.int().positive(),
  expires: z.int(),
});
// Stable identifier for the reviewed local harness adapter and its single
// manual transition. Only the server builds this plan from compiler results.
export const harnessAdapter = 'db77c063-7968-45b0-a367-a37cc55fcad7';
export const runPlan = z.strictObject({
  run: id,
  operation: operation_id,
  scope: scopeKey,
  book: id,
  graph: digest,
  policy: digest,
  executor: id,
  sensor: id,
  trigger: id,
  feed: id,
  binding: id,
  event: z.enum(['refresh', 'deploy', 'candidate', 'generate']),
  rules: z.array(rule).min(1).max(32),
  quota: z.number().nonnegative(),
  dependencies: z.array(id).max(200),
  limits: limits.optional(),
  harness: z
    .strictObject({
      verb: z.enum(['apply', 'rollback']),
      binding: digest,
      release: digest,
      previous: digest.nullable(),
    })
    .optional(),
});
const proof = z.strictObject({
  trial: id,
  model: z.string().max(100),
  httpStatus: z.literal(200),
  transparent: z.literal(true),
  quality: z.number().min(0).max(1),
  latencyMs: z.int().nonnegative(),
  costMicros: z.int().nonnegative(),
  at: z.int(),
});
const state = z.enum(['idle', 'reserved', 'running', 'verified', 'ready', 'failed']);
export const runStep = z.strictObject({
  run: id,
  event: runPlan.shape.event,
  operation: operation_id,
  sensor: id,
  index: z.int().positive(),
  from: state,
  to: state,
  result: z.enum(['intent', 'dispatch', 'canary', 'success', 'failure']),
  trigger: id,
  feed: id,
  binding: id,
  executor: id,
  transition: id,
  guard: z.literal(true),
  graph: digest,
  policy: digest,
  proof: proof.optional(),
});
export type Plan = z.output<typeof runPlan>;
export type Step = z.output<typeof runStep>;
export function chooseTransition(rules: Plan['rules'], quota: number) {
  const [a, b] = rules
    .filter(
      (r) =>
        r.guard === 'always' ||
        r.guard === 'genai-v1beta' ||
        (r.guard === 'available' && quota > 0) ||
        (r.guard === 'exhausted' && quota === 0),
    )
    .sort((a, b) => a.priority - b.priority);
  return a?.priority === b?.priority ? undefined : a;
}
function advance(
  plan: Plan,
  from: Step['from'],
  index: number,
  result: Step['result'],
  evidence?: Step['proof'],
): Step | undefined {
  const { run, trigger, feed, binding, executor, graph, policy, event, limits } = plan;
  const selected = chooseTransition(plan.rules, plan.quota);
  if (
    plan.harness &&
    (event !== 'deploy' ||
      executor !== harnessAdapter ||
      binding !== harnessAdapter ||
      trigger !== plan.operation ||
      feed !== plan.book ||
      plan.sensor !== plan.book ||
      !plan.dependencies.includes(plan.book) ||
      plan.rules.length !== 1 ||
      selected?.edge !== harnessAdapter ||
      selected.guard !== 'always' ||
      selected.priority !== 0)
  )
    return;
  const paid = event === 'candidate' || event === 'generate';
  if (!selected || paid !== !!limits || plan.rules.some((r) => (r.guard === 'genai-v1beta') !== paid)) return;
  let to: Step['to'];
  if (from === 'idle' && result === 'intent') to = 'reserved';
  else if (from === 'reserved' && result === 'dispatch') to = 'running';
  else if ((from === 'running' || from === 'reserved') && result === 'failure') to = 'failed';
  else if (
    from === 'running' &&
    result === 'canary' &&
    limits &&
    evidence &&
    evidence.model === limits.model &&
    evidence.trial === limits.trial &&
    evidence.at <= limits.expires &&
    evidence.at >= limits.expires - 300000 &&
    evidence.quality >= limits.min_quality &&
    evidence.latencyMs <= limits.max_latency_ms &&
    evidence.costMicros <= limits.max_cost_micros
  )
    to = 'verified';
  else if (result === 'success' && from === (paid ? 'verified' : 'running')) to = 'ready';
  else return;
  const step = {
    run,
    event,
    sensor: plan.sensor,
    operation: plan.operation,
    index,
    from,
    to,
    result,
    trigger,
    feed,
    binding,
    executor,
    graph,
    policy,
    transition: selected.edge,
    guard: true as const,
    ...(result === 'canary' ? { proof: evidence } : {}),
  };
  return runStep.safeParse(step).data;
}
export function verifyTrace(plan: Plan, steps: Step[]) {
  if (!runPlan.safeParse(plan).success || steps.length > 4) return false;
  let from: Step['from'] = 'idle';
  for (const [i, s] of steps.entries()) {
    if (!runStep.safeParse(s).success) return false;
    const expected = advance(plan, from, i + 1, s.result, s.proof);
    if (!expected || canonicalJson(expected) !== canonicalJson(s)) return false;
    from = s.to;
  }
  return true;
}
export function nextStep(plan: Plan, steps: Step[], result: Step['result'], proof?: Step['proof']) {
  if (!verifyTrace(plan, steps)) return;
  return advance(plan, steps.at(-1)?.to ?? 'idle', steps.length + 1, result, proof);
}
