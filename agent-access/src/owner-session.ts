import { libraryEnabled, recordConsent, type LibraryEnv } from './library-provider';
import {
  ActionAuthError,
  ActionForbiddenError,
  ActionValidationError,
  graphScopes,
  sha256Hex,
  type ActionAuthContext,
} from '@activity-logger/core';
import { PostgresActionStore, withPgClient } from '@activity-logger/core/postgres';
import { z } from 'zod';
import { revokeSockets } from './sync-sockets';
import { matchesOwnerCode, ownerId } from './owner-auth';

type GraphEnv = Partial<Pick<DeployEnv, 'GRAPH_ACTIONS_ENABLED' | 'GRAPH_DB' | 'TENANT_SYNC' | 'UI_PRESENCE'>>;
type SessionEnv = LibraryEnv & GraphEnv & Pick<DeployEnv, 'OAUTH_KV' | 'PUBLIC_ORIGIN'> & { OWNER_ACCESS_CODE?: string };

export function graphDatabase(env: GraphEnv) {
  return env.GRAPH_ACTIONS_ENABLED === 'true' ? env.GRAPH_DB : undefined;
}

export function withStore<T>(db: Hyperdrive, run: (store: PostgresActionStore) => Promise<T>) {
  return withPgClient(db.connectionString, (client) => run(new PostgresActionStore(client)));
}

export async function grantConnection(
  binding: GraphEnv['TENANT_SYNC'],
  db: Hyperdrive,
  ownerHash: string,
  scopes: readonly string[],
  connection: ActionAuthContext['connection'],
  expiresAtMs: number | null,
) {
  const granted = await withStore(db, (store) =>
    store.transaction(async (tx) => {
      const tenant = await tx.bindWorkerOwner(ownerHash);
      const auth: ActionAuthContext = {
        ...tenant,
        actorId: tenant.tenantId,
        transport: 'ui',
        connection,
        scopes,
        excludedEntityIds: [],
        expiresAtMs,
        revokedAtMs: null,
      };
      await tx.upsertConnectionPolicy(auth);
      return auth;
    }),
  );
  if (granted.credentialEpoch > 1)
    await revokeSockets(binding, granted.tenantId, { minCredentialEpoch: granted.credentialEpoch });
  return granted;
}

const cookieName = '__Host-activity-session';
const lifetime = 43200;
const cookie = (id: string, age: number) =>
  `${cookieName}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${age}`;
const sessionKey = async (id: string) => 'owner-session:' + (await sha256Hex(id));

function readCookie(request: Request) {
  return request.headers
    .get('Cookie')
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(cookieName + '='))
    ?.slice(cookieName.length + 1);
}

export async function authenticateOwnerSession(request: Request, env: SessionEnv) {
  const id = readCookie(request);
  const db = graphDatabase(env);
  if (!db || !id || !env.OWNER_ACCESS_CODE) return null;
  const session = await env.OAUTH_KV.get<ActionAuthContext>(await sessionKey(id), 'json');
  if (
    !session?.expiresAtMs ||
    session.expiresAtMs <= Date.now() ||
    session.ownerHash !== (await ownerId(env.OWNER_ACCESS_CODE))
  )
    return null;
  return withStore(db, (store) => store.transaction((tx) => tx.verifyConnectionPolicy(session)));
}

function status(auth: ActionAuthContext, headers?: HeadersInit) {
  return Response.json(
    { authenticated: true, allow_secret: auth.scopes.includes('graph:read-secret'), tenant_id: auth.tenantId, expires_at: new Date(auth.expiresAtMs ?? 0).toISOString() },
    { headers },
  );
}

export async function sessionRoute(request: Request, env: SessionEnv, db: Hyperdrive) {
  const { pathname } = new URL(request.url);
  if (request.method === 'GET' && pathname === '/v2/session') {
    const auth = await authenticateOwnerSession(request, env);
    if (!auth) throw new ActionAuthError();
    return status(auth);
  }
  if (request.method !== 'POST' || request.headers.get('Origin') !== env.PUBLIC_ORIGIN)
    throw new ActionForbiddenError();
  if (pathname === '/v2/session/logout') {
    const id = readCookie(request);
    if (id) {
      const key = await sessionKey(id);
      const session = await env.OAUTH_KV.get<ActionAuthContext>(key, 'json');
      if (session) {
        await withStore(db, (store) => store.revokeConnectionPolicy(session.tenantId, session.connection.id));
        const binding = env.UI_PRESENCE;
        if (binding) await binding.get(binding.idFromName(session.tenantId)).revoke(session.connection.id);
        await revokeSockets(env.TENANT_SYNC, session.tenantId, { connectionId: session.connection.id });
      }
      await env.OAUTH_KV.delete(key);
    }
    return Response.json({ authenticated: false }, { headers: { 'Set-Cookie': cookie('', 0) } });
  }
  if (pathname !== '/v2/session/login') return new Response(null, { status: 404 });
  const body = z.strictObject({ code: z.string(), allow_secret: z.boolean().optional(),
    allow_playbooks: z.boolean().optional(), allow_media: z.boolean().optional(), allow_providers: z.boolean().optional(), allow_candy_admin: z.boolean().optional() }).safeParse(await request.json().catch(() => null));
  if (!body.success) throw new ActionValidationError();
  if (!matchesOwnerCode(body.data.code, env.OWNER_ACCESS_CODE)) throw new ActionAuthError();
  const auth = await grantConnection(
    env.TENANT_SYNC,
    db,
    await ownerId(body.data.code),
    graphScopes.filter(scope => (scope !== 'graph:read-secret' || body.data.allow_secret === true) &&
      (scope !== 'media:write' || (libraryEnabled(env) && body.data.allow_media === true))),
    {
      id: crypto.randomUUID(),
      clientName: 'Activity Logger',
      ownerLabel: null,
      label: 'Owner web session',
    },
    Date.now() + lifetime * 1000,
  );
  await recordConsent(env, auth, body.data.allow_providers === true, body.data.allow_candy_admin === true,
    body.data.allow_playbooks === true);
  const id = crypto.randomUUID() + crypto.randomUUID();
  await env.OAUTH_KV.put(await sessionKey(id), JSON.stringify(auth), { expirationTtl: lifetime });
  return status(auth, { 'Set-Cookie': cookie(id, lifetime) });
}
