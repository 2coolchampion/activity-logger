import {
  ActionForbiddenError, ActionValidationError, actionRegistry, executeAction,
  presenceActionModule, presenceLimit, satisfiesScopes, type ActionAuthContext, type PresencePort,
} from '@activity-logger/core';
import { readRequestBody } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { checkStream } from './v2-text-http';
import { withStore } from './owner-session';

type Env = Partial<Pick<DeployEnv, 'UI_PRESENCE' | 'TEXT_STREAMS'>> & Pick<DeployEnv, 'PUBLIC_ORIGIN'>;
export const isPresence = (name: string) => presenceActionModule.actions.some(a => a.name === name);

export function presenceAction(env: Env, db: Hyperdrive, auth: ActionAuthContext, name: string, input: unknown) {
  const binding = env.UI_PRESENCE;
  const stub = binding?.get(binding.idFromName(auth.tenantId));
  const presence: PresencePort | undefined = stub && {
    active: () => stub.active(),
    send: (version, ids) => stub.send(version, ids),
  };
  return withStore(db, store => {
    store.text.checkRevision = (id, revision) => checkStream(env, auth, id, revision);
    return executeAction(actionRegistry, name, input, auth, Object.assign(store, { presence }));
  });
}

export async function handlePresence(request: Request, auth: ActionAuthContext, env: Env) {
  if (auth.transport !== 'ui' || request.headers.get('Origin') !== env.PUBLIC_ORIGIN ||
      !satisfiesScopes(auth.scopes, ['graph:read', 'ui:context', 'ui:control']) || !auth.expiresAtMs)
    throw new ActionForbiddenError();
  const binding = env.UI_PRESENCE;
  if (!binding) return new Response(null, { status: 404 });
  const url = new URL(request.url);
  const tab = z.uuid().safeParse(url.searchParams.get('tab'));
  if (!tab.success) throw new ActionValidationError();
  const stub = binding.get(binding.idFromName(auth.tenantId));
  const headers = { 'X-Tab': JSON.stringify({
    tab: tab.data, connectionId: auth.connection.id, credentialEpoch: auth.credentialEpoch,
    expiresAtMs: auth.expiresAtMs,
  }) };
  if (request.method === 'GET' && url.pathname === '/v2/presence/ws') {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 });
    return stub.fetch('https://presence/ws', { headers: { ...headers, Upgrade: 'websocket' } });
  }
  if (request.method === 'POST' && url.pathname === '/v2/presence/heartbeat') {
    const body = await readRequestBody(request, presenceLimit);
    if (body.tooLarge) throw new ActionValidationError();
    return stub.fetch('https://presence/heartbeat', { method: 'POST', headers, body: body.text });
  }
  return new Response(null, { status: 404 });
}
