import {
  ActionNotFoundError, actionRegistry, executeAction, phase2ActionModule, phase3ActionModule, syncActionRegistry,
  legacyEdgeDelete, listAuthorizedActions, type ActionAuthContext,
} from '@activity-logger/core';
import { PostgresActionStore, withPgClient } from '@activity-logger/core/postgres';
import { z } from 'zod';
import { captureProjection } from './canvas-projection';
import { canvasCapture } from './canvas-capture';
import { serveAsset, sweep } from './phase2-media';
import { phase2Provider, phase3Configured, type Phase2Env } from './phase2-provider';
import { isPresence } from './v2-presence';
import { notifyTenantSync } from './v2-sync-http';

type Bindings = Phase2Env & Partial<Pick<DeployEnv, 'TENANT_SYNC' | 'TEXT_STREAMS' | 'UI_PRESENCE'>> &
  Pick<DeployEnv, 'PUBLIC_ORIGIN'>;

const policyActions = new Set(['candy_configure', 'candy_propose', 'candy_rollback']);
const phase3 = new Set<string>(phase3ActionModule.actions.map(action => action.name));
const phase2 = new Set<string>(phase2ActionModule.actions.map(action => action.name));

export async function graphActions(env: Bindings, db: Hyperdrive, auth: ActionAuthContext,
  ctx: ExecutionContext, sync = false, streamer = false) {
  const provider = phase2Provider(env, auth, true);
  const active = async () => provider.enabled() && !(await env.MEDIA?.head('control/disabled'));
  const enabled = await active().catch(() => false);
  const admin = enabled && auth.scopes.includes('graph:write') && await provider.admin?.(auth).catch(() => false);
  const registry = new Map(sync ? syncActionRegistry : actionRegistry);
  if (sync && !enabled) registry.set(legacyEdgeDelete.name, legacyEdgeDelete);
  // Shared client registries may contain Phase 3 schemas. Admit actions only
  // through the live execution gate below, including future deployment steps.
  for (const name of phase3) registry.delete(name);
  for (const name of phase2) {
    if (!enabled || (policyActions.has(name) && !admin)) registry.delete(name);
  }
  const available = async (caller: ActionAuthContext) => !!await provider.phase3Enabled?.(caller);
  const live = enabled && await available(auth);
  const execute = live && !streamer && await provider.phase3Execute?.(auth);
  if (phase3Configured(env) && !(execute && admin && auth.scopes.includes('media:write') &&
      await provider.consent?.(auth).catch(() => false))) {
    registry.delete('candy_generate');
    registry.delete('candy_propose');
  }
  if (live) {
    for (const action of phase3ActionModule.actions) {
      if (action.name === 'candy_history' && !admin) continue;
      if (action.name === 'read_skill' || execute) registry.set(action.name, action);
    }
    const binding = env.UI_PRESENCE;
    if (binding && !streamer) {
      const capture = canvasCapture({
        active: () => binding.get(binding.idFromName(auth.tenantId)).captureSession(),
        enabled: available,
      });
      registry.set(capture.name, capture);
    }
  }
  // A false feature check selects the legacy Candy path in core. A live
  // shutdown or failed R2 check on an enabled Worker must abort that path.
  const runtime = phase3Configured(env) ? {
    ...provider,
    async phase3Enabled(current: ActionAuthContext) {
      if (!await available(current)) throw new ActionNotFoundError();
      return true;
    },
  } : provider;
  const withStore = <T>(run: (store: PostgresActionStore) => Promise<T>) =>
    withPgClient(db.connectionString, client => run(Object.assign(
      new PostgresActionStore(client, enabled ? runtime : undefined), { captureProjection: captureProjection(client) },
    )));

  async function process(job: string) {
    if (!await active()) return;
    await withStore(async store => {
      await store.processPhase2Job(auth, job);
      await notifyTenantSync(env, auth.tenantId, store.syncSeq);
    });
  }

  async function invoke(name: string, input: unknown) {
    const authorized = () => name === 'read_skill' ? available(auth) : provider.phase3Execute?.(auth);
    if (phase3.has(name) && !await authorized()) throw new ActionNotFoundError();
    const { result, seq } = await withStore(async store => {
      const result = await executeAction(registry, name, input, auth, store);
      return { result, seq: store.syncSeq };
    });
    await notifyTenantSync(env, auth.tenantId, seq, ctx);
    if (phase3.has(name) && !await authorized()) throw new ActionNotFoundError();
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
  // HTTP discovery and MCP registration share the same live feature and
  // permission filters, including the Phase 2 workspace projections.
  function discover() {
    return listAuthorizedActions(registry, auth.scopes)
      .filter(action => env.UI_PRESENCE || !isPresence(action.name))
      .filter(action => env.TEXT_STREAMS || !action.name.startsWith('text_'));
  }
  return { registry, discover, invoke, download };
}

export type GraphActions = Awaited<ReturnType<typeof graphActions>>;
