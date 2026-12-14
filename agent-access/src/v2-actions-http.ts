import { isPresence, presenceAction } from './v2-presence';
import { textResponse } from './v2-text-http';
import { graphActions } from './phase2-actions';
import {
  ActionError,
  ActionConflictError,
  ActionForbiddenError,
  ActionValidationError,
  assertSafeJsonInput,
  listAuthorizedActions,
  type ActionAuthContext,
} from '@activity-logger/core';
import { z } from 'zod';

export async function privateResponse(run: () => Promise<Response>) {
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    response =
      error instanceof ActionError
        ? Response.json(
            {
              error: error.code,
              message: error.message,
              details: error instanceof ActionConflictError ? error.details : undefined,
            },
            { status: error.status },
          )
        : Response.json({ error: 'service_unavailable' }, { status: 503 });
  }
  if (response.webSocket) return response;
  const result = new Response(response.body, response);
  result.headers.set('Cache-Control', 'private, no-store');
  result.headers.append('Vary', 'Authorization, Cookie');
  return result;
}

export async function handleActions(
  request: Request,
  db: Hyperdrive,
  auth: ActionAuthContext,
  env: Partial<Pick<DeployEnv, 'TENANT_SYNC' | 'TEXT_STREAMS' | 'UI_PRESENCE'>> & Pick<DeployEnv, 'PUBLIC_ORIGIN'>,
  ctx: ExecutionContext,
) {
  const { pathname, searchParams } = new URL(request.url);
  const streamer = searchParams.get('streamer_mode') === '1';
  if (streamer)
    auth = { ...auth, scopes: auth.scopes.filter(scope => scope !== 'graph:read-secret') };
  const operations = await graphActions(env, db, auth, ctx, searchParams.get('sync') === '1', streamer);
  if (pathname.startsWith('/v2/media/')) return operations.download(request);
  const { registry } = operations;
  if (pathname === '/v2/actions' && request.method === 'GET') {
    const actions = listAuthorizedActions(registry, auth.scopes)
      .filter((a) => env.UI_PRESENCE || !isPresence(a.name))
      .filter((a) => env.TEXT_STREAMS || !a.name.startsWith('text_'))
      .map(
        ({
          name,
          description,
          requiredScopes,
          secretScope,
          sensitivity,
          annotations,
          idempotency,
          inputSchema,
          outputSchema,
        }) => ({
          name,
          description,
          requiredScopes,
          secretScope,
          sensitivity,
          annotations,
          idempotency,
          inputSchema: z.toJSONSchema(inputSchema, { io: 'input' }),
          outputSchema: z.toJSONSchema(outputSchema),
        }),
      );
    return Response.json({ actions });
  }
  const name = pathname.match(/^\/v2\/actions\/([a-z_]+)$/)?.[1];
  if (!name || request.method !== 'POST') return new Response(null, { status: 404 });
  if (auth.transport === 'ui' && request.headers.get('Origin') !== new URL(request.url).origin) {
    throw new ActionForbiddenError();
  }
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) throw new ActionValidationError();
  const input = await request.json().catch(() => {
    throw new ActionValidationError();
  });
  assertSafeJsonInput(input);
  if (isPresence(name)) return Response.json(await presenceAction(env, db, auth, name, input));
  if (name.startsWith('text_')) return textResponse(env, db, auth, name, input);
  const { result, seq } = await operations.invoke(name, input);
  return Response.json(result, { headers: seq ? { 'X-Sync-Seq': String(seq) } : {} });
}
