import { graphActions } from './library-actions';
import { aiEnrichmentEnabled, libraryEnabled, playbooksConfigured, recordConsent, type LibraryEnv } from './library-provider';
import { handlePresence } from './v2-presence';
import { handleText } from './v2-text-http';
import { handleSync } from './v2-sync-http';
import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  OAuthError,
  authorizationErrorRedirect,
  insufficientScope,
  type ConsentDescription,
  type OAuthHelpers,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { ActionAuthError, ActionForbiddenError, ActionValidationError, assertSafeJsonInput, graphScopes, validScopes,
  type ActionAuthContext, type GraphScope } from '@activity-logger/core';
import { authenticateOwnerSession, grantConnection, graphDatabase, sessionRoute, withStore } from './owner-session';
import { handleActions, privateResponse } from './v2-actions-http';
import { registerGraphTools } from './v2-actions-mcp';
import { McpServer, createMcpHandler, readRequestBody } from '@modelcontextprotocol/server';
import { escapeHtml, labelHasControlCharacters, matchesOwnerCode, ownerCodePattern, ownerId } from './owner-auth';
import { reviewSyncedQuery } from './synced-approval';
import { manageSyncedReadGrants } from './synced-grant-management';
import { createSyncedQueryServer } from './synced-query';
import {
  approvalPath, grantPath, syncedScope, syncedWriteScope, type Connection, type SyncedJournal,
} from './synced-query-store';

// Secrets, local overrides, and the helper injected by OAuthProvider are not Wrangler bindings.
export type AccessEnv = LibraryEnv & Pick<DeployEnv | LocalEnv | QueryFixtureEnv, 'OAUTH_KV' | 'PUBLIC_ORIGIN'> & {
  OAUTH_PROVIDER: OAuthHelpers;
  GRAPH_ACTIONS_ENABLED?: string;
  GRAPH_DB?: Hyperdrive;
  UI_PRESENCE?: DeployEnv['UI_PRESENCE'];
  TEXT_STREAMS?: DeployEnv['TEXT_STREAMS'];
  TENANT_SYNC?: DeployEnv['TENANT_SYNC'];
  OWNER_ACCESS_CODE?: string;
  ENABLE_DCR?: string;
};

type SyncedAccess = SyncedJournal & { mode: 'release' | 'fixture' };

const retiredScope = 'notes:read';
const offlineScope = 'offline_access';
const syncedCredentialIdleSeconds = 31 * 24 * 60 * 60;

type RequestedScopes = { read: boolean; write: boolean; graph: GraphScope[] };

const syncedScopes = [syncedScope, syncedWriteScope, offlineScope];

const descriptions: Record<GraphScope, string> = {
  'graph:read': 'Read schemas and graph data except items marked #secret.',
  'graph:read-secret': 'Also read graph data marked #secret.',
  'graph:write': 'Create Entities and change Entity metadata, Traits, Edges and Resolver Slots.',
  'media:write': 'Stage private uploads. Attaching them also requires graph:write.',
  'schema:write': 'Publish and roll back Trait schemas and see affected Entity IDs.',
  'ui:context': 'Read current UI context and, when enabled with graph:read, request a redacted Canvas layout image.',
  'ui:control': 'Control the user interface.',
};

function requestedScopes(scopes: string[], sync: SyncedAccess | undefined, db?: Hyperdrive): RequestedScopes | null {
  if (!validScopes(scopes)) return null;
  const graph = graphScopes.filter(scope => scopes.includes(scope));
  const write = scopes.includes(syncedWriteScope);
  const read = scopes.includes(syncedScope) || (!write && !graph.length);
  if ((!db && graph.length) || (!sync && (read || write))) return null;
  return { read, write, graph };
}

export function createAccessWorker<Env extends AccessEnv>(
  resolveSync: (env: Env) => SyncedAccess | undefined | Promise<SyncedAccess | undefined>,
  fixtureRoute?: (
    request: Parameters<NonNullable<ExportedHandler<Env>['fetch']>>[0], env: Env, sync: SyncedJournal,
  ) => Promise<Response> | undefined,
) {
  const worker = {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.origin !== env.PUBLIC_ORIGIN) return new Response('Use the configured service origin.', { status: 400 });
      if (url.pathname === '/health' && request.method === 'GET') return new Response('ok');

      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) return new Response('Origin not allowed.', { status: 403 });
      const db = graphDatabase(env);
      const graphSync = url.pathname === '/v2/sync' || url.pathname.startsWith('/v2/sync/');
      const text = url.pathname.startsWith('/v2/text/');
      const presence = url.pathname.startsWith('/v2/presence/');
      const actions = url.pathname.startsWith('/v2/media/') || presence || text || graphSync || url.pathname === '/v2/actions' || url.pathname.startsWith('/v2/actions/');
      const session = url.pathname === '/v2/session' || url.pathname.startsWith('/v2/session/');
      const identityHeaders = ['X-Tenant-Id', 'X-Actor-Id', 'X-Connection-Id', 'X-Scopes'];
      if (db && (actions || session || url.pathname === '/mcp') && identityHeaders.some(h => request.headers.has(h))) {
        throw new ActionValidationError();
      }
      if (actions || session) {
        if (!db) return new Response(null, {status:404});
        if (!env.OWNER_ACCESS_CODE || !ownerCodePattern.test(env.OWNER_ACCESS_CODE)) throw new ActionAuthError();
        if (session) return sessionRoute(request, env, db);
        if (!request.headers.has('Authorization') && request.headers.has('Cookie')) {
          const auth = await authenticateOwnerSession(request, env);
          if (!auth) throw new ActionAuthError();
          if (presence) return handlePresence(request, auth, env);
          if (text) return handleText(request, db, auth, env);
          return graphSync ? handleSync(request, db, auth, env) : handleActions(request, db, auth, env, ctx);
        }
      }
      const sync = await resolveSync(env);
      const fixtureResponse = sync?.mode === 'fixture' && fixtureRoute?.(request, env, sync);
      if (fixtureResponse) return fixtureResponse;
      const ownerCode = env.OWNER_ACCESS_CODE;
      if (sync && (url.pathname === grantPath || url.pathname.startsWith(approvalPath))) {
        if (!ownerCode || !ownerCodePattern.test(ownerCode)) return new Response('Service unavailable.', { status: 503 });
        return url.pathname === grantPath
          ? manageSyncedReadGrants(request, url, sync, ownerCode)
          : reviewSyncedQuery(request, url, sync, ownerCode);
      }
      const configuredOwnerCode = ownerCode && ownerCodePattern.test(ownerCode) ? ownerCode : undefined;
      if ((url.pathname === '/mcp' || url.pathname === '/authorize') && !configuredOwnerCode) {
        return new Response('The owner access code has not been configured.', { status: 503 });
      }

      const provider = new OAuthProvider<Env>({
        apiRoute: '/mcp',
        onError: () => undefined,
        apiHandler: {
          async fetch(req, _bindings, context) {
            if (new URL(req.url).pathname !== '/mcp') return new Response('Not found.', { status: 404 });
            if (!configuredOwnerCode) return new Response('The owner access code has not been configured.', { status: 503 });
            const { auth, props } = context as OAuthResourceContext<{
              connection?: Connection;
              graph?: ActionAuthContext;
              syncedJournal?: string;
              credentialExpiresAtMs?: number;
            }>;
            const owner = await ownerId(configuredOwnerCode);
            if (auth.userId !== owner) {
              return new Response('This connection has expired. Sign in again.', {
                status: 401,
                headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` },
              });
            }
            const connection = props?.connection;
            const syncedRead = auth.scope.includes(syncedScope);
            const syncedWrite = auth.scope.includes(syncedWriteScope);
            const hasSynced = (syncedRead || syncedWrite) && sync &&
              (sync.mode !== 'release' || props?.syncedJournal === sync.journal);
            if (!connection || !validScopes(auth.scope)) return insufficientScope(auth, [syncedScope]);
            let graph: ActionAuthContext | undefined;
            if (db && props.graph && graphScopes.some(scope => auth.scope.includes(scope))) {
              const grant = props.graph;
              if (grant.ownerHash !== owner || grant.connection.id !== connection.id) throw new ActionAuthError();
              // CLI is a self-reported HTTP transport hint. It cannot change identity or permissions.
              const transport = !actions ? 'mcp' : request.headers.get('X-Action-Transport') === 'cli' ? 'cli' : 'http';
              graph = await withStore(db, store => store.transaction(tx => tx.verifyConnectionPolicy({
                ...grant, transport, scopes: auth.scope.filter(scope => grant.scopes.includes(scope)),
                expiresAtMs: auth.expiresAt === undefined ? null : auth.expiresAt * 1000,
              })));
            }
            if (actions) {
              if (presence || !graph || !db) throw new ActionForbiddenError();
              if (text) return handleText(request, db, graph, env);
              return graphSync ? handleSync(request, db, graph, env) : handleActions(request, db, graph, env, ctx);
            }
            if (!hasSynced && !graph) {
              return insufficientScope(auth, [syncedWrite && !syncedRead ? syncedWriteScope : syncedScope]);
            }
            const operations = db && graph ? await graphActions(env, db, graph, ctx) : undefined;
            const maxRequestBodySize = operations?.registry.has('import_chat') && graph?.scopes.includes('graph:write')
              ? 8 * 1024 * 1024 : syncedWrite ? 640 * 1024 : 64 * 1024;
            const handler = createMcpHandler(() => {
              const server = hasSynced && sync ? createSyncedQueryServer(
                sync, url.origin, owner, connection, props?.credentialExpiresAtMs ?? null,
                { canRead: syncedRead, canWrite: syncedWrite },
              ) : new McpServer({ name: 'activity-logger', version: '0.1.0' });
              if (db && graph && operations) registerGraphTools(server, db, graph, env, operations);
              return server;
            }, { maxRequestBodySize });
            // The SDK parses tool arguments before invoking the registered callback.
            if (req.method !== 'POST') return handler.fetch(req);
            const body = await readRequestBody(req, maxRequestBodySize);
            if (body.tooLarge) return new Response(null, { status: 413 });
            let parsedBody: unknown;
            try {
              parsedBody = JSON.parse(body.text);
            } catch {
              throw new ActionValidationError();
            }
            assertSafeJsonInput(parsedBody);
            return handler.fetch(req, { parsedBody });
          },
        },
        defaultHandler: { fetch: (req, bindings) => consent(req, bindings, sync) },
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        clientRegistrationEndpoint: env.ENABLE_DCR === 'true' ? '/oauth/register' : undefined,
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: db ? [...(sync ? syncedScopes : [offlineScope]), ...graphScopes.filter(s => s !== 'media:write' || libraryEnabled(env))] : sync ? syncedScopes : [],
        requiredScopes: sync ? [syncedScope] : [],
        accessTokenTTL: 15 * 60,
        refreshTokenTTL: 7 * 24 * 60 * 60,
        tokenExchangeCallback: async ({ userId, scope, requestedScope, props }) => {
          const currentOwner = configuredOwnerCode ? await ownerId(configuredOwnerCode) : null;
          if (!currentOwner || userId !== currentOwner) {
            throw new OAuthError('invalid_grant', { description: 'This connection has expired. Sign in again.' });
          }
          if (scope.includes(retiredScope)) {
            throw new OAuthError('invalid_grant', { description: 'Selected-copy access has been retired.' });
          }
          if (!validScopes(requestedScope)) {
            throw new OAuthError('invalid_scope', { description: 'Invalid scope combination.' });
          }
          if (!sync) return;
          if ((!scope.includes(syncedScope) && !scope.includes(syncedWriteScope)) ||
              !requestedScope.includes(offlineScope) || !props?.connection) return;
          // Renew connection identity independently of read permission. Its idle
          // window covers a late owner approval after the most recent access token.
          // Certify only an access token issued with that refresh window.
          const credentialExpiresAtMs = (Math.floor(Date.now() / 1000) + syncedCredentialIdleSeconds) * 1000;
          return {
            accessTokenProps: { ...props, credentialExpiresAtMs },
            refreshTokenTTL: syncedCredentialIdleSeconds,
            refreshTokenIdleTTL: syncedCredentialIdleSeconds,
          };
        },
        resourceMetadata: { resource: `${url.origin}/mcp`, authorization_servers: [url.origin] },
      });
      // The provider additionally checks the request path against the token audience.
      // Both transports share the existing /mcp resource. Dispatch the original action
      // request only from the verified handler, never from the consent fallback.
      const resource = actions ? new Request(url.origin + '/mcp', { headers: { Authorization: request.headers.get('Authorization') ?? '' } }) : request;
      return provider.fetch(resource, env, ctx);
    },
  } satisfies ExportedHandler<Env>;
  return {
    fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      const run = () => worker.fetch(request, env, ctx);
      return path === '/mcp' || path.startsWith('/v2/') ? privateResponse(run) : run();
    },
  } satisfies ExportedHandler<Env>;
}

async function consent(request: Request, env: AccessEnv, sync: SyncedAccess | undefined) {
  if (new URL(request.url).pathname !== '/authorize') return new Response('Not found.', { status: 404 });
  const db = graphDatabase(env);
  if (!sync && !db) return new Response('Synced access is unavailable.', { status: 503 });
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === 'GET') {
      const authorization = await oauth.parseAuthRequest(request);
      const requested = requestedScopes(authorization.scope, sync, db);
      if (!requested || (requested.graph.includes('media:write') && !libraryEnabled(env))) {
        return Response.redirect(authorizationErrorRedirect(authorization, 'invalid_scope'), 302);
      }
      const details = await oauth.describeConsent(authorization);
      const pending = await oauth.beginConsent(authorization);
      pending.headers.set('Content-Type', 'text/html; charset=utf-8');
      pending.headers.set('Cache-Control', 'no-store');
      // Chromium applies form-action to redirects after a form submission.
      const callbackOrigin = new URL(authorization.redirectUri).origin;
      pending.headers.set('Content-Security-Policy',
        `default-src 'none'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'`);
      return new Response(consentPage(details, pending.handle, requested, env), { headers: pending.headers });
    }

    if (request.method !== 'POST') return new Response('Method not allowed.', { status: 405 });
    if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
      return new Response('Expected an authorization form.', { status: 415 });
    }
    const form = await request.formData();
    const handle = form.get('handle');
    if (typeof handle !== 'string' || handle.length > 256) return new Response('Invalid sign-in form.', { status: 400 });

    if (form.get('decision') === 'deny') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const code = form.get('code');
    if (form.get('decision') !== 'approve' || typeof code !== 'string' || !matchesOwnerCode(code, env.OWNER_ACCESS_CODE)) {
      return new Response('Incorrect owner access code. Return to the sign-in page to retry.', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const rawConnectionLabel = form.get('connection_label');
    let ownerLabel: string | null = null;
    if (typeof rawConnectionLabel === 'string' && rawConnectionLabel.trim().length > 0) {
      const trimmed = rawConnectionLabel.trim();
      if (trimmed.length > 120 || labelHasControlCharacters.test(trimmed)) {
        return new Response('Enter a connection label of 1–120 characters.', {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      ownerLabel = trimmed;
    }

    const approved = await oauth.approveConsent(request, handle);
    const requested = requestedScopes(approved.request.scope, sync, db);
    if (!requested || (requested.graph.includes('media:write') && !libraryEnabled(env))) {
      return new Response('This sign-in scope is unavailable.', { status: 400 });
    }
    if ((requested.graph.includes('graph:read-secret') && form.get('grant_secret') !== '1') ||
        (requested.graph.includes('media:write') && form.get('grant_media') !== '1')) {
      return Response.json({ error: 'invalid_scope' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    const scope: string[] = [...requested.graph];
    if (requested.read) scope.push(syncedScope);
    if (requested.write || (requested.read && form.get('grant_write') === '1')) scope.push(syncedWriteScope);
    if (approved.request.scope.includes(offlineScope)) scope.push(offlineScope);
    const details = await oauth.describeConsent(approved.request);
    const id = crypto.randomUUID();
    const clientName = details.clientName.slice(0, 100);
    const connection: ActionAuthContext['connection'] = {
      id,
      clientName,
      ownerLabel,
      label: ownerLabel ? `${ownerLabel} (${clientName})` : `${clientName} · ${id.slice(0, 8)}`,
    };
    const owner = await ownerId(code);
    let graph: ActionAuthContext | undefined;
    if (db && requested.graph.length) {
      try {
        graph = await grantConnection(env.TENANT_SYNC, db, owner, scope, connection, null);
        if (scope.includes('graph:read')) await recordConsent(env, graph, form.get('grant_providers') === '1',
          scope.includes('graph:write') && form.get('grant_candy_admin') === '1', form.get('grant_playbooks') === '1');
      } catch {
        return new Response('Graph access unavailable.', { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: owner,
      metadata: {},
      scope,
      props: { connection, graph, ...(sync?.mode === 'release' ? { syncedJournal: sync.journal } : {}) },
      // Two consented grants for the same harness client must have independent connection identities.
      revokeExistingGrants: false,
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return new Response('This sign-in request could not be verified. Start again from the MCP client.', {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    throw error;
  }
}

function consentPage(details: ConsentDescription, handle: string, requested: RequestedScopes, env: AccessEnv) {
  const clientDomain = details.clientDomain
    ? `Client domain <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : 'This client supplied its own name.';
  const permissionText = !requested.write && !requested.read
    ? 'use the following permissions?'
    : requested.write && requested.read
    ? 'create and edit text notes in your synced journal and request approval for synced-text queries? You can also give this connection 30 days of read access from a query approval page.'
    : requested.write
      ? 'create and edit text notes in your synced journal? This connection will not be able to read existing notes.'
      : 'request approval for synced-text queries? You can also give this connection 30 days of access from a query approval page.';
  const approveLabel = requested.write ? 'Allow write access' : 'Connect';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Activity Logger</title>
<main>
  <h1>Connect to Activity Logger</h1>
  <p>Allow <strong>${escapeHtml(details.clientName)}</strong> to ${permissionText}</p>
  ${requested.write ? '<p><strong>Write permission requested:</strong> This connection will be able to create and edit text notes attributed to this connection.</p>' : ''}
  ${requested.graph.map(scope => `<p><strong>${scope}</strong> ${descriptions[scope]}</p>`).join('')}
  <p>${clientDomain} Sign-in returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  ${details.redirectIsLoopback ? '<p>Continue if you just started connecting from an app on your computer.</p>' : ''}
  <form method="post">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    <p><label>Connection or device label (optional) <input name="connection_label" type="text" maxlength="120" placeholder="e.g. MacBook Air"></label></p>
    ${requested.graph.includes('media:write') ? '<p><label><input name="grant_media" type="checkbox" value="1" required> Allow private media uploads</label></p>' : ''}
    ${libraryEnabled(env) && aiEnrichmentEnabled(env) && requested.graph.includes('graph:read') ? '<p><label><input name="grant_providers" type="checkbox" value="1"> Allow Cloudflare Workers AI and Google Gemini to process permitted text, queries and media for this connection. Generation may incur charges.</label></p>' : ''}
    ${playbooksConfigured(env) && requested.graph.includes('graph:read') && requested.graph.includes('graph:write') ? '<p><label><input name="grant_playbooks" type="checkbox" value="1"> Allow automation execution, including Sensor refresh and skill deployment</label> to the configured harness. Eligible Memory Icon generation and canaries also require media, provider and administration consent.</p>' : ''}
    ${libraryEnabled(env) && requested.graph.includes('graph:read') && requested.graph.includes('graph:write') ? '<p><label><input name="grant_candy_admin" type="checkbox" value="1"> Allow changing Memory Icon models, prompts, spending limits and promotion policy</label></p>' : ''}
    ${requested.graph.includes('graph:read-secret') ? '<p><label><input name="grant_secret" type="checkbox" value="1"> Also allow access to #secret graph data</label></p>' : ''}
    ${requested.read && !requested.write ? '<p><label><input name="grant_write" type="checkbox" value="1"> Allow creating and editing synced notes (notes:synced-write)</label></p>' : ''}
    <p><label>Owner access code <input name="code" type="password" autocomplete="current-password" maxlength="64"></label></p>
    <button name="decision" value="approve">${approveLabel}</button>
    <button name="decision" value="deny">Deny</button>
  </form>
</main>
</html>`;
}
