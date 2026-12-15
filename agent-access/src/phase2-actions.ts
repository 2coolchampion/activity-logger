import {
  ActionNotFoundError, actionRegistry, executeAction, phase2ActionModule, syncActionRegistry,
  type ActionAuthContext,
} from '@activity-logger/core';
import { PostgresActionStore, withPgClient } from '@activity-logger/core/postgres';
import { z } from 'zod';
import { serveAsset, sweep } from './phase2-media';
import { phase2Provider, type Phase2Env } from './phase2-provider';
import { notifyTenantSync } from './v2-sync-http';

type Bindings = Phase2Env & Partial<Pick<DeployEnv, 'TENANT_SYNC' | 'TEXT_STREAMS' | 'UI_PRESENCE'>> &
  Pick<DeployEnv, 'PUBLIC_ORIGIN'>;

const policyActions = new Set(['candy_configure', 'candy_propose', 'candy_rollback']);
const phase2 = new Set<string>(phase2ActionModule.actions.map(action => action.name));

export async function graphActions(env: Bindings, db: Hyperdrive, auth: ActionAuthContext,
  ctx: ExecutionContext, sync = false) {
  const provider = phase2Provider(env, auth, true);
  const active = async () => provider.enabled() && !(await env.MEDIA?.head('control/disabled'));
  const enabled = await active().catch(() => false);
  const admin = enabled && auth.scopes.includes('graph:write') && await provider.admin?.(auth).catch(() => false);
  const registry = new Map(sync ? syncActionRegistry : actionRegistry);
  for (const name of phase2) {
    if (!enabled || (policyActions.has(name) && !admin)) registry.delete(name);
  }
  const withStore = <T>(run: (store: PostgresActionStore) => Promise<T>) =>
    withPgClient(db.connectionString, client => run(new PostgresActionStore(client, enabled ? provider : undefined)));

  async function process(job: string) {
    if (!await active()) return;
    await withStore(async store => {
      await store.processPhase2Job(auth, job);
      await notifyTenantSync(env, auth.tenantId, store.syncSeq);
    });
  }

  async function invoke(name: string, input: unknown) {
    const { result, seq } = await withStore(async store => {
      const result = await executeAction(registry, name, input, auth, store);
      return { result, seq: store.syncSeq };
    });
    await notifyTenantSync(env, auth.tenantId, seq, ctx);
    if (phase2.has(name)) {
      if (!await active()) throw new ActionNotFoundError();
      if (name === 'media_stage' && env.MEDIA) ctx.waitUntil(sweep(env.MEDIA).catch(() => undefined));
      // Receipts may be retried after the caller lost the response. The store
      // claims jobs atomically and verifies the connection again at completion.
      if (typeof result.job_id === 'string') ctx.waitUntil(process(result.job_id).catch(() => {
        console.warn('Phase 2 job interrupted. Check source status before retrying.');
      }));
    }
    return { result, seq };
  }

  async function download(request: Request) {
    const path = new URL(request.url).pathname.split('/');
    const parsed = z.tuple([z.uuid(), z.enum(['original','webp','avif','candy'])]).safeParse(path.slice(3));
    if (!enabled || request.method !== 'GET' || !parsed.success) throw new ActionNotFoundError();
    const [id, kind] = parsed.data;
    return serveAsset(env, kind, async () => {
      if (!await active()) throw new ActionNotFoundError();
      return withStore(store => store.resolveMedia(auth, id, kind));
    });
  }
  return { registry, invoke, download };
}

export type GraphActions = Awaited<ReturnType<typeof graphActions>>;
