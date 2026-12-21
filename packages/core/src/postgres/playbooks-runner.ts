import { z } from 'zod';
import {
  ActionForbiddenError,
  canonicalJson,
  sha256Hex,
  type PlaybookRequest,
  type LibraryProvider,
} from '../index.ts';
import { chooseTransition, rule, type Plan } from '../playbook.ts';
import { conflict, requireMatch, type LibraryGraph } from './library-graph.ts';
import { Projection, fingerprint, unavailable } from './playbooks-projection.ts';
import { appendStep, gate, invalid, trace } from './playbooks-trace.ts';

type Input<N extends PlaybookRequest['name']> = Extract<PlaybookRequest, { name: N }>['input'];
type Request = Input<'sensor_refresh' | 'playbook_deploy'>;
export async function defineRunner(g: LibraryGraph, i: Input<'playbook_define'>) {
  const { scope, sensor_id: sensor, policy_id: policy, view_id: view } = i;
  if (new Set([sensor, policy, view]).size !== 3) unavailable();
  const p = new Projection(g, scope);
  await p.include(sensor, policy, view);
  for (const name of ['#run-log', '#run-step', '#health', '#runtime-fact', '#delivery'])
    await g.provision(name);
  const book = await g.create(),
    executor = await g.create();
  for (const [id, name] of [
    [book, '#playbook'],
    [sensor, '#sensor'],
    [policy, '#policy'],
  ] as const) {
    const marker = (await p.fields([id])).find((f) => f.scope === scope && f.trait_name === name);
    if (marker) {
      if (!marker.managed || canonicalJson(marker.data) !== '{}') unavailable();
    } else await g.trait(id, name, {}, undefined, scope);
  }
  await g.trait(executor, '#inbox', { book }, undefined, scope);
  await g.edge(sensor, book, 'triggers', 0, { event: 'quota' }, scope);
  await g.edge(sensor, book, 'feeds', 0, { input: 'runner.quota' }, scope);
  await g.edge(book, policy, 'transition', 0, { event: 'quota', guard: 'always', priority: 0 }, scope);
  await g.edge(book, executor, 'executed_by', 0, { adapter: 'inbox' }, scope);
  await g.edge(book, view, 'has_resource', 0, { purpose: 'view' }, scope);
  await resolveRunner(g, book, scope);
  return { playbook_id: book, executor_id: executor, revision: 1 };
}
export async function resolveRunner(g: LibraryGraph, book: string, scope: string, shadow?: number) {
  const p = new Projection(g, scope);
  const inputs = await p.links([book], ['triggers', 'feeds'], true);
  const links = await p.links([book], ['executed_by', 'transition', 'has_resource']);
  function one(rows: typeof inputs, rel: string, props: unknown) {
    const items = rows.filter((e) => e.relation_type === rel);
    if (items.length !== 1 || canonicalJson(items[0]!.props) !== canonicalJson(props)) unavailable();
    return items[0]!;
  }
  const trigger = one(inputs, 'triggers', { event: 'quota' }),
    feed = one(inputs, 'feeds', { input: 'runner.quota' });
  const sensor = trigger.source_id;
  if (sensor !== feed.source_id) unavailable();
  const binding = one(links, 'executed_by', { adapter: 'inbox' }),
    executor = binding.target_id;
  const view = one(links, 'has_resource', { purpose: 'view' }).target_id;
  const transitions = links.filter((e) => e.relation_type === 'transition');
  const rules = transitions.map((e) => {
    const { event, ...props } = e.props;
    if (event !== 'quota' || props.guard === 'genai-v1beta' || 'edge' in props) unavailable();
    return rule.parse({ ...props, edge: e.edge_id });
  });
  if (!rules.length || rules.length > 32) unavailable();
  const fields = await p.fields([...p.ids]);
  function marker(id: string, name: string, value: unknown = {}) {
    const row = fields.findLast((f) => f.entity_id === id && f.trait_name === name);
    if (!row?.managed || canonicalJson(row.data) !== canonicalJson(value)) unavailable();
  }
  marker(book, '#playbook');
  marker(sensor, '#sensor');
  marker(executor, '#inbox', { book });
  for (const e of transitions) marker(e.target_id, '#policy');
  const raw = z
    .number()
    .nonnegative()
    .parse(fields.findLast((f) => f.entity_id === sensor && f.trait_name === 'runner.quota')?.data);
  // This adapter supports a single policy per View. Reject transitions
  // outside that policy even if their guards are currently inactive.
  const target = transitions[0]!.target_id;
  if (transitions.some((e) => e.target_id !== target)) unavailable();
  const initial = await p.view(view, { runner: sensor, quota: raw, policy: target });
  if (!initial.slots.length) unavailable();
  const graph = await fingerprint([scope, p.revisions]);
  const policy = await fingerprint([
    rules,
    fields.filter((f) => transitions.some((e) => f.entity_id === e.target_id)),
  ]);
  const revision = (await g.store.findEntity(g.tenant, book, false))!.revision;
  const source = (
    await g.db.query(
      `SELECT data_jsonb fact FROM traits t JOIN managed_trait_schemas USING(tenant_id,trait_name)
 WHERE tenant_id=$1 AND entity_id=$2 AND trait_name='#runtime-fact' AND scope_key=$3`,
      [g.tenant, book, scope],
    )
  ).rows[0]?.fact;
  const last = (
    await g.db.query(
      `SELECT job_id,state,created_at FROM source_jobs WHERE tenant_id=$1 AND runtime_plan->>'book'=$2
 AND runtime_plan->>'scope'=$3 ORDER BY created_at DESC,job_id DESC LIMIT 1`,
      [g.tenant, book, scope],
    )
  ).rows[0];
  let health = 'idle',
    last_run = null;
  if (last) {
    const previous = await trace(g, last.job_id);
    if (previous.plan.graph === graph || last.state === 'failed') {
      health = previous.valid ? last.state : 'failed';
      last_run = last.job_id;
      if (health === 'pending' && Date.now() - last.created_at.getTime() > 30000) health = 'failed';
    }
  }
  let fact = null;
  if (source?.graph === graph && source.source_sensor_id === sensor) {
    const verified = await trace(g, source.run);
    if (
      !verified.valid ||
      verified.plan.quota !== source.quota ||
      verified.plan.book !== book ||
      verified.plan.graph !== graph ||
      verified.plan.event !== 'refresh' ||
      verified.steps.at(-1)?.to !== 'ready'
    )
      invalid();
    const { quota, verified_at, stale_after, source_sensor_id } = source;
    fact = {
      quota,
      verified_at,
      stale_after,
      source_sensor_id,
      stale: health === 'failed' || Date.parse(stale_after) <= Date.now(),
    };
  }
  const quota = fact?.quota ?? raw;
  if (!chooseTransition(rules, quota) || (shadow !== undefined && !chooseTransition(rules, shadow)))
    unavailable();
  const before = quota === raw ? initial : await p.view(view, { runner: sensor, quota, policy: target });
  const after =
    shadow === undefined ? before : await p.view(view, { runner: sensor, quota: shadow, policy: target });
  const delivered = (
    await g.db.query(
      `SELECT revision FROM traits WHERE tenant_id=$1 AND entity_id=$2 AND scope_key=$3 AND trait_name='#delivery'`,
      [g.tenant, executor, scope],
    )
  ).rows[0];
  const source_revision = await fingerprint([graph, source?.run ?? null, delivered?.revision ?? 0, before]);
  const bindings = {
    book,
    scope,
    graph,
    policy,
    sensor,
    executor,
    trigger: trigger.edge_id,
    feed: feed.edge_id,
    binding: binding.edge_id,
    rules,
    quota,
    dependencies: [...p.ids].sort(),
  };
  return { bindings, raw, preview: { before, after, fact, health, last_run, revision, source_revision } };
}
type Resolved = Awaited<ReturnType<typeof resolveRunner>>;
export async function delivery(g: LibraryGraph, current: Resolved) {
  const { executor, scope, book, graph } = current.bindings;
  const row = (
    await g.db.query(
      `SELECT data_jsonb FROM traits JOIN managed_trait_schemas USING(tenant_id,trait_name)
 WHERE tenant_id=$1 AND entity_id=$2 AND trait_name='#delivery' AND scope_key=$3`,
      [g.tenant, executor, scope],
    )
  ).rows[0]?.data_jsonb;
  if (!row) unavailable();
  const t = await trace(g, row.run);
  if (
    !t.valid ||
    t.plan.book !== book ||
    t.plan.executor !== executor ||
    t.plan.graph !== graph ||
    t.plan.event !== 'deploy' ||
    t.steps.at(-1)?.to !== 'ready' ||
    row.document !== canonicalJson(current.preview.before) ||
    row.digest !== (await sha256Hex(row.document))
  )
    unavailable();
  return { run_id: row.run, digest: row.digest, document: row.document };
}
async function receipt(g: LibraryGraph, name: string, i: Request) {
  const op = await g.store.lockOperation(g.tenant, g.operation);
  const payload = await fingerprint([g.auth.actorId, g.auth.connection.id, g.auth.credentialEpoch, i]);
  if (op && (op.actionName !== name || op.payloadSha256 !== payload)) conflict();
  return { op, payload };
}
export async function reserveRunner(
  g: LibraryGraph,
  name: string,
  i: Request,
  prior: Awaited<ReturnType<typeof receipt>>,
) {
  const { op, payload } = prior;
  if (op) {
    const t = await trace(g, String(op.response.run_id));
    if (!t.owned || t.plan.operation !== g.operation) invalid();
    return;
  }
  const { bindings, preview } = await resolveRunner(g, i.playbook_id, i.scope);
  requireMatch(preview.revision, i.base_revision);
  requireMatch(preview.source_revision, i.source_revision);
  if (preview.health === 'pending' || !chooseTransition(bindings.rules, bindings.quota)) conflict();
  const event = name === 'sensor_refresh' ? 'refresh' : 'deploy';
  if (event === 'deploy' && (!preview.fact || preview.fact.stale)) conflict();
  const run = await g.job(i.playbook_id, crypto.randomUUID(), 'playbook');
  await g.db.query('UPDATE source_jobs SET created_at=clock_timestamp() WHERE tenant_id=$1 AND job_id=$2', [
    g.tenant,
    run,
  ]);
  const plan: Plan = { ...bindings, run, operation: g.operation, event };
  await appendStep(g, plan, 'intent');
  await g.trait(plan.book, '#health', { health: 'pending' }, undefined, i.scope);
  await g.store.saveOperation(g.auth, g.operation, {
    actionName: name,
    payloadSha256: payload,
    response: { run_id: run, status: 'pending' },
  });
}
export { receipt };
export async function finishRunner(
  g: LibraryGraph,
  p: LibraryProvider,
  name: string,
  i: Request,
  prior: Awaited<ReturnType<typeof receipt>>,
) {
  const op = prior.op;
  if (!op) invalid();
  const run = String(op.response.run_id);
  const t = await trace(g, run);
  if (!t.owned || t.plan.operation !== g.operation || t.plan.book !== i.playbook_id)
    throw new ActionForbiddenError();
  const { plan } = t;
  const { preview, bindings, raw } = await resolveRunner(g, i.playbook_id, i.scope);
  if (op.response.status !== 'pending') {
    if (!t.valid || plan.graph !== bindings.graph || op.response.status !== t.state) invalid();
    return op.response;
  }
  const fail = async () => {
    if (t.valid && ['intent', 'dispatch'].includes(t.steps.at(-1)!.result))
      await appendStep(g, plan, 'failure');
    return complete('failed');
  };
  async function complete(status: 'failed' | 'ready') {
    const result = { run_id: run, status };
    await g.db.query('UPDATE source_jobs SET state=$3 WHERE tenant_id=$1 AND job_id=$2', [
      g.tenant,
      run,
      status,
    ]);
    if (preview.last_run === run || !preview.last_run)
      await g.trait(plan.book, '#health', { health: status }, undefined, i.scope);
    await g.db.query(
      'UPDATE action_operations SET response_json=$3,sync_seq=$4 WHERE tenant_id=$1 AND operation_id=$2',
      [g.tenant, g.operation, result, g.store.syncSeq],
    );
    return result;
  }
  if (
    !t.valid ||
    t.steps.at(-1)?.result !== 'intent' ||
    preview.last_run !== run ||
    preview.health !== 'pending' ||
    preview.source_revision !== i.source_revision ||
    preview.revision !== i.base_revision ||
    canonicalJson({
      ...bindings,
      run,
      event: name === 'sensor_refresh' ? 'refresh' : 'deploy',
      operation: g.operation,
    }) !== canonicalJson(plan)
  )
    return fail();
  // Both the local quota probe and the reviewed inbox are transactional.
  // A crash rolls back dispatch and the effect together, leaving the intent retryable.
  await appendStep(g, plan, 'dispatch');
  await gate(g, p);
  if (plan.event === 'refresh') {
    const probe = (
      await g.db.query(
        `SELECT data_jsonb quota FROM traits WHERE tenant_id=$1 AND entity_id=$2 AND trait_name='runner.quota'
 AND scope_key IN ('global',$3) ORDER BY (scope_key=$3) DESC LIMIT 1`,
        [g.tenant, plan.sensor, i.scope],
      )
    ).rows[0];
    if (probe?.quota !== raw) return fail();
    const now = Date.now();
    await g.trait(
      plan.book,
      '#runtime-fact',
      {
        run,
        graph: plan.graph,
        quota: raw,
        verified_at: new Date(now).toISOString(),
        stale_after: new Date(now + 300000).toISOString(),
        source_sensor_id: plan.sensor,
      },
      'runner-quota',
      i.scope,
    );
  } else {
    if (!preview.fact || preview.fact.stale) return fail();
    const document = canonicalJson(preview.before);
    if (document.length > 65536) return fail();
    await g.trait(
      plan.executor,
      '#delivery',
      { run, document, digest: await sha256Hex(document) },
      undefined,
      i.scope,
    );
  }
  await appendStep(g, plan, 'success');
  return complete('ready');
}
