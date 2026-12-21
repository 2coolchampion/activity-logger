import type { Client } from 'pg';
import {
  ActionError,
  ActionForbiddenError,
  satisfiesScopes,
  type LibraryProvider,
  type PlaybookRequest,
  type PlaybookStore,
} from '../index.ts';
import type { PostgresActionStore } from './index.ts';
import { lockSequence, type SyncWriter } from './sync-write.ts';
import { LibraryGraph } from './library-graph.ts';
import { compileSkill, unavailable } from './playbooks-projection.ts';
import {
  defineRunner,
  delivery,
  finishRunner,
  receipt,
  reserveRunner,
  resolveRunner,
} from './playbooks-runner.ts';
import { harnessStep, reviewHarness } from './playbooks-harness.ts';
import { gate, trace } from './playbooks-trace.ts';
import { control, requireAdmin } from './library-candy.ts';

async function dispatch(g: LibraryGraph, p: LibraryProvider, r: PlaybookRequest) {
  switch (r.name) {
    case 'read_skill':
      return (await compileSkill(g, r.input.skill_id, r.input.scope)).bundle;
    case 'authorize_skill_deployment':
      return reviewHarness(g, r.input);
    case 'playbook_define':
      return defineRunner(g, r.input);
    case 'playbook_preview':
      return (await resolveRunner(g, r.input.playbook_id, r.input.scope, r.input.quota)).preview;
    case 'playbook_delivery':
      return delivery(g, await resolveRunner(g, r.input.playbook_id, r.input.scope));
    case 'playbook_history': {
      const { plan, steps, valid } = await trace(g, r.input.run_id);
      if (plan.limits) await requireAdmin(p, g);
      const end = steps.at(-1)?.to;
      return {
        plan: valid ? plan : null,
        steps: valid ? steps : [],
        valid,
        diagnostic: !valid
          ? 'invalid_trace'
          : end === 'ready'
            ? null
            : end === 'failed'
              ? 'failed'
              : 'incomplete',
      };
    }
    case 'candy_history': {
      await requireAdmin(p, g);
      const status = await control(g, p, 'candy_status', {});
      if (!status.audit) unavailable();
      const { rows } = await g.db.query(
        `SELECT job_id,state FROM source_jobs WHERE tenant_id=$1 AND runtime_plan->>'book'=$2
 ORDER BY created_at DESC LIMIT 20`,
        [g.tenant, status.entity_id],
      );
      const runs = [];
      for (const row of rows) {
        const t = await trace(g, row.job_id);
        runs.push({
          run_id: row.job_id,
          valid: t.valid,
          event: t.valid ? t.plan.event : 'invalid',
          status: t.valid ? row.state : 'failed',
        });
      }
      return { runs, legacy: status.audit.map((entry) => ({ ...entry, verifiable: false })) };
    }
    default:
      unavailable();
  }
}
async function safe<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ActionError) throw e;
    unavailable();
  }
}
export function playbookStore(
  db: Client,
  store: PostgresActionStore,
  writer: SyncWriter,
  p: LibraryProvider,
): PlaybookStore {
  async function work(g: LibraryGraph, r: PlaybookRequest, reserve = false) {
    await gate(g, p, r.name === 'read_skill');
    if (r.name === 'skill_deployment_step') {
      if (!satisfiesScopes(g.auth.scopes, ['graph:read', 'graph:write'])) throw new ActionForbiddenError();
      if (reserve && r.input.step !== 'dispatch') return;
      const result = await harnessStep(g, r.input, reserve);
      await gate(g, p);
      return result;
    }
    if (r.name === 'sensor_refresh' || r.name === 'playbook_deploy') {
      if (!satisfiesScopes(g.auth.scopes, ['graph:read', 'graph:write'])) throw new ActionForbiddenError();
      const prior = await receipt(g, r.name, r.input);
      await lockSequence(db, g.tenant);
      const result = reserve
        ? await reserveRunner(g, r.name, r.input, prior)
        : await finishRunner(g, p, r.name, r.input, prior);
      await gate(g, p);
      return result;
    }
    await lockSequence(db, g.tenant);
    const response = await dispatch(g, p, r);
    await gate(g, p, r.name === 'read_skill');
    return response;
  }
  return {
    prepare(name, input, auth) {
      return safe(() =>
        store.transaction(async () => {
          const caller = await store.verifyConnectionPolicy(auth);
          return work(
            new LibraryGraph(db, caller, String(input.operation_id), store, writer),
            { name, input } as PlaybookRequest,
            true,
          );
        }),
      );
    },
    run(name, input, ctx) {
      return safe(() =>
        work(new LibraryGraph(db, ctx.auth, String(input.operation_id ?? ''), store, writer), {
          name,
          input,
        } as PlaybookRequest),
      );
    },
    async replay(name, value, ctx) {
      if (name !== 'playbook_define') return false;
      const g = new LibraryGraph(db, ctx.auth, '', store, writer);
      await gate(g, p);
      await lockSequence(db, g.tenant);
      const row = (
        await db.query(
          `SELECT scope_key FROM traits t JOIN action_operations a ON a.tenant_id=t.tenant_id AND a.response_json->>'playbook_id'=t.entity_id::text
 WHERE t.tenant_id=$1 AND t.entity_id=$2 AND t.trait_name='#playbook' AND a.action_name='playbook_define' AND a.actor_id=$3 AND a.connection_id=$4`,
          [g.tenant, value.playbook_id, g.auth.actorId, g.auth.connection.id],
        )
      ).rows[0];
      if (!row) return false;
      const current = await resolveRunner(g, String(value.playbook_id), row.scope_key);
      return current.bindings.executor === value.executor_id;
    },
  };
}
