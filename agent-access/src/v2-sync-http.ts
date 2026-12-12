import { checkStream } from './v2-text-http';
import {
  ActionForbiddenError,
  ActionValidationError,
  satisfiesScopes,
  type ActionAuthContext,
} from '@activity-logger/core';
import { z } from 'zod';
import { withStore } from './owner-session';

type SyncEnv = Partial<Pick<DeployEnv, 'TENANT_SYNC' | 'TEXT_STREAMS'>> & Pick<DeployEnv, 'PUBLIC_ORIGIN'>;

export function notifyTenantSync(
  env: SyncEnv,
  tenant: string,
  seq: number | undefined,
  ctx?: ExecutionContext,
) {
  const binding = env.TENANT_SYNC;
  if (!binding || !seq) return;
  const send = async () => {
    const stub = binding.get(binding.idFromName(tenant));
    await stub.fetch('https://tenant/notify', { method: 'POST', body: JSON.stringify({ seq, tenant }) });
  };
  // A missed hint is repaired by the next pull.
  const pending = send().catch(() => undefined);
  if (ctx) ctx.waitUntil(pending);
  else return pending;
}

export async function handleSync(request: Request, db: Hyperdrive, auth: ActionAuthContext, env: SyncEnv) {
  if (!satisfiesScopes(auth.scopes, ['graph:read'])) throw new ActionForbiddenError();
  const { pathname, searchParams: q } = new URL(request.url);
  if (q.get('streamer_mode') === '1')
    auth = { ...auth, scopes: auth.scopes.filter((s) => s !== 'graph:read-secret') };
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  if (pathname === '/v2/sync/ws') {
    if (auth.transport === 'ui' && request.headers.get('Origin') !== env.PUBLIC_ORIGIN)
      throw new ActionForbiddenError();
    if (!env.TENANT_SYNC) return new Response(null, { status: 503 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response(null, { status: 426 });
    const stub = env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName(auth.tenantId));
    const identity = {
      connectionId: auth.connection.id,
      expiresAtMs: auth.expiresAtMs,
      credentialEpoch: auth.credentialEpoch,
    };
    return stub.fetch('https://tenant/ws', {
      headers: { Upgrade: 'websocket', 'X-Tenant': auth.tenantId, 'X-Credential': JSON.stringify(identity) },
    });
  }
  const ids = z.array(z.uuid()).max(100).safeParse(q.getAll('entity_id'));
  if (!ids.success) throw new ActionValidationError();
  if (pathname === '/v2/sync/lazy') {
    const [id] = ids.data;
    if (!id || ids.data.length !== 1) throw new ActionValidationError();
    const names = q.getAll('trait_name');
    return Response.json(
      await withStore(db, (s) => s.lazyResponse(auth, id, names.length ? names : undefined)),
    );
  }
  if (pathname !== '/v2/sync') return new Response(null, { status: 404 });
  const include = q.get('include_lazy') ?? 'false';
  if (!['true', 'false', '1', '0'].includes(include)) throw new ActionValidationError();
  const page = await withStore(db, (s) =>
    s.pullSync(auth, {
      afterSeq: Number(q.get('after') ?? 0),
      limit: q.has('limit') ? Number(q.get('limit')) : undefined,
      includeLazy: include === 'true' || include === '1',
      entityIds: ids.data.length ? ids.data : undefined,
    }),
  );
  const streams =
    page.mode === 'snapshot'
      ? (page.snapshot.textStreams ?? [])
      : page.entries.flatMap((entry) =>
          entry.recordKind === 'text_stream' && entry.payload && 'plain_text' in entry.payload
            ? [entry.payload]
            : [],
        );
  const checks = new Map(streams.map((row) => [row.entity_id, row.revision]));
  await Promise.all([...checks].map(([id, revision]) => checkStream(env, auth, id, revision)));
  return Response.json(page);
}
