import {
  ActionError,
  ActionForbiddenError,
  ActionValidationError,
  actionRegistry,
  assertSafeJsonInput,
  canReadSecrets,
  executeAction,
  type ActionAuthContext,
} from '@activity-logger/core';
import { z } from 'zod';
import { withStore } from './owner-session';

type TextEnv = Partial<Pick<DeployEnv, 'TEXT_STREAMS'>> & Pick<DeployEnv, 'PUBLIC_ORIGIN'>;

function stream(env: TextEnv, auth: ActionAuthContext, id: string) {
  const binding = env.TEXT_STREAMS;
  if (!binding) throw new ActionError(503, 'service_unavailable', 'Text streams unavailable.');
  return binding.get(binding.idFromName(auth.tenantId + ':' + id.toLowerCase()));
}

export async function checkStream(env: TextEnv, auth: ActionAuthContext, id: string, revision: number) {
  const response = await stream(env, auth, id).fetch('https://text/check?revision=' + revision);
  if (!response.ok) throw new ActionError(503, 'projection_pending', 'Text projection pending.');
}

export async function textAction(
  env: TextEnv,
  db: Hyperdrive,
  auth: ActionAuthContext,
  name: string,
  raw: unknown,
  headers?: Headers,
) {
  assertSafeJsonInput(raw);
  const action = actionRegistry.get(name);
  const input = action?.inputSchema.safeParse(raw);
  if (!action || !input?.success) throw new ActionValidationError();
  // Search needs a single tenant-wide database snapshot. Every stream
  // reserves its accepted revision there before any client can observe it.
  if (name === 'text_search')
    return withStore(db, (store) => {
      store.text.checkRevision = (id, revision) => checkStream(env, auth, id, revision);
      return executeAction(actionRegistry, name, raw, auth, store);
    });
  const stub = stream(env, auth, String(input.data.entity_id));
  const response = await stub.fetch('https://text/action', {
    method: 'POST',
    body: JSON.stringify({ auth, name, input: input.data }),
  });
  if (!response.ok) {
    const { error, message } = await response.json<{ error: string; message: string }>();
    throw new ActionError(response.status, error, message);
  }
  const seq = response.headers.get('X-Sync-Seq');
  if (seq) headers?.set('X-Sync-Seq', seq);
  return action.outputSchema.parse(await response.json());
}

export async function textResponse(
  env: TextEnv,
  db: Hyperdrive,
  auth: ActionAuthContext,
  name: string,
  input: unknown,
) {
  const headers = new Headers();
  const result = await textAction(env, db, auth, name, input, headers);
  return Response.json(result, { headers });
}

export async function handleText(request: Request, db: Hyperdrive, auth: ActionAuthContext, env: TextEnv) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/v2\/text\/([^/]+)(?:\/(ws|patch|promote))?$/);
  const id = z.uuid().safeParse(match?.[1]);
  if (!id.success) return new Response(null, { status: 404 });
  const entity_id = id.data.toLowerCase();
  const route = match?.[2];
  if (!route && request.method === 'GET')
    return Response.json(
      await textAction(env, db, auth, 'text_read', {
        entity_id,
        streamer_mode: url.searchParams.get('streamer_mode') === '1',
      }),
    );
  if (auth.transport === 'ui' && request.headers.get('Origin') !== env.PUBLIC_ORIGIN)
    throw new ActionForbiddenError();
  if (route === 'ws' && request.method === 'GET') {
    if (!canReadSecrets(auth.scopes)) throw new ActionForbiddenError();
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response(null, { status: 426 });
    return stream(env, auth, entity_id).fetch('https://text/ws', {
      headers: {
        Upgrade: 'websocket',
        'X-Stream-Auth': encodeURIComponent(JSON.stringify(auth)),
        'X-Entity': entity_id,
      },
    });
  }
  if ((route === 'patch' || route === 'promote') && request.method === 'POST') {
    if (!request.headers.get('Content-Type')?.startsWith('application/json'))
      throw new ActionValidationError();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ActionValidationError();
    return textResponse(env, db, auth, 'text_' + route, { ...body, entity_id });
  }
  return new Response(null, { status: 405 });
}
