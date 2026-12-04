import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  insufficientScope,
  type ConsentDescription,
  type OAuthHelpers,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { fixturePath } from './fixture-journal';
import fixtureSync from './fixture-sync';
import { createNotesServer } from './notes';
import { escapeHtml, matchesOwnerCode, ownerCodePattern, ownerId } from './owner-auth';
import { manageShares } from './sharing';
import { reviewSyncedQuery } from './synced-approval';
import { manageSyncedReadGrants } from './synced-grant-management';
import { createSyncedQueryServer } from './synced-query';
import { approvalPath, grantPath, syncedScope, type Connection } from './synced-query-store';

interface Env {
  NOTES: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_ORIGIN: string;
  OWNER_ACCESS_CODE?: string;
  ENABLE_DCR?: string;
  SYNCED_QUERY_FIXTURE?: string;
  MIGRATION_ACTIVATION_FIXTURE?: true;
  SYNC?: D1Database;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
}

const readScope = 'notes:read';
const offlineScope = 'offline_access';
const syncedCredentialIdleSeconds = 31 * 24 * 60 * 60;

function syncedFixture(env: Env) {
  return env.SYNCED_QUERY_FIXTURE === 'true' ? env.SYNC : undefined;
}

function advertisedReadScope(env: Env) {
  return syncedFixture(env) ? syncedScope : readScope;
}

function allowedScopes(env: Env) {
  return syncedFixture(env) ? [readScope, syncedScope, offlineScope] : [readScope, offlineScope];
}

function requestedReadScope(scopes: string[], env: Env) {
  const wantsSynced = scopes.includes(syncedScope);
  const wantsLegacy = scopes.includes(readScope);
  if ((wantsSynced && wantsLegacy) || scopes.some((scope) => !allowedScopes(env).includes(scope))) return null;
  if (wantsSynced) return syncedScope;
  if (wantsLegacy) return readScope;
  return advertisedReadScope(env);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.PUBLIC_ORIGIN) return new Response('Use the configured service origin.', { status: 400 });
    if (url.pathname === '/health' && request.method === 'GET') return new Response('ok');

    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Origin not allowed.', { status: 403 });
    const sync = syncedFixture(env);
    if (sync && (url.pathname === fixturePath || url.pathname.startsWith(`${fixturePath}/`))) {
      return fixtureSync.fetch(request, { ...env, SYNC: sync });
    }
    if (sync && (url.pathname === grantPath || url.pathname.startsWith(approvalPath))) {
      if (!ownerCodePattern.test(env.OWNER_ACCESS_CODE ?? '')) return new Response('Service unavailable.', { status: 503 });
      return url.pathname === grantPath
        ? manageSyncedReadGrants(request, url, sync, env.OWNER_ACCESS_CODE!)
        : reviewSyncedQuery(request, url, sync, env.OWNER_ACCESS_CODE!);
    }
    if (url.pathname === '/sharing/notes' || url.pathname.startsWith('/sharing/notes/')) {
      const code = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!code || !matchesOwnerCode(code, env.OWNER_ACCESS_CODE)) {
        return new Response('Enter the owner access code.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
      }
      return manageShares(request, url, env.NOTES, Boolean(sync));
    }
    if ((url.pathname === '/mcp' || url.pathname === '/authorize') && !ownerCodePattern.test(env.OWNER_ACCESS_CODE ?? '')) {
      return new Response('The owner access code has not been configured.', { status: 503 });
    }

    const provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: {
        async fetch(req, bindings, context) {
          if (new URL(req.url).pathname !== '/mcp') return new Response('Not found.', { status: 404 });
          const { auth, props } = context as OAuthResourceContext<{
            connection?: Connection;
            credentialExpiresAtMs?: number;
          }>;
          const owner = await ownerId(bindings.OWNER_ACCESS_CODE!);
          if (auth.userId !== owner) {
            return new Response('This connection has expired. Sign in again.', {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` },
            });
          }
          const sync = syncedFixture(bindings);
          const synced = auth.scope.includes(syncedScope);
          const legacy = auth.scope.includes(readScope);
          const connection = props?.connection;
          if (synced && (legacy || !sync || !connection)) return insufficientScope(auth, [syncedScope]);
          if (!synced && !legacy) return insufficientScope(auth, [readScope]);
          const handler = createMcpHandler(() => synced
            ? createSyncedQueryServer(sync!, url.origin, owner, connection!, props.credentialExpiresAtMs ?? null)
            : createNotesServer(bindings.NOTES, Boolean(sync)), {
            maxRequestBodySize: 64 * 1024,
          });
          return handler.fetch(req);
        },
      },
      defaultHandler: { fetch: consent },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: env.ENABLE_DCR === 'true' ? '/oauth/register' : undefined,
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: allowedScopes(env),
      requiredScopes: [advertisedReadScope(env)],
      accessTokenTTL: 15 * 60,
      refreshTokenTTL: 7 * 24 * 60 * 60,
      tokenExchangeCallback: sync ? ({ scope, requestedScope, props }) => {
        if (!scope.includes(syncedScope) || !requestedScope.includes(offlineScope) || !props?.connection) return;
        // Renew connection identity independently of read permission. Its idle
        // window covers a late owner approval after the most recent access token.
        // Certify only an access token issued with that refresh window.
        const credentialExpiresAtMs = (Math.floor(Date.now() / 1000) + syncedCredentialIdleSeconds) * 1000;
        return {
          accessTokenProps: { connection: props.connection, credentialExpiresAtMs },
          refreshTokenTTL: syncedCredentialIdleSeconds,
          refreshTokenIdleTTL: syncedCredentialIdleSeconds,
        };
      } : undefined,
      resourceMetadata: { resource: `${url.origin}/mcp`, authorization_servers: [url.origin] },
    });
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

async function consent(request: Request, env: Env) {
  if (new URL(request.url).pathname !== '/authorize') return new Response('Not found.', { status: 404 });
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === 'GET') {
      const authorization = await oauth.parseAuthRequest(request);
      const mode = requestedReadScope(authorization.scope, env);
      if (!mode) {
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
      return new Response(consentPage(details, pending.handle, mode === syncedScope), { headers: pending.headers });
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
    const expected = env.OWNER_ACCESS_CODE!;
    if (form.get('decision') !== 'approve' || typeof code !== 'string' || !matchesOwnerCode(code, expected)) {
      return new Response('Incorrect owner access code. Return to the sign-in page to retry.', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const approved = await oauth.approveConsent(request, handle);
    const mode = requestedReadScope(approved.request.scope, env);
    if (!mode) {
      return new Response('This sign-in scope is unavailable.', { status: 400 });
    }
    const synced = mode === syncedScope;
    const scope: string[] = [mode];
    if (approved.request.scope.includes(offlineScope)) scope.push(offlineScope);
    let connection: Connection | undefined;
    if (synced) {
      const details = await oauth.describeConsent(approved.request);
      const id = crypto.randomUUID();
      connection = { id, label: `${details.clientName.slice(0, 100)} · ${id.slice(0, 8)}` };
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: await ownerId(expected),
      metadata: {},
      scope,
      props: synced ? { connection } : {},
      // Two consented grants for the same harness client must have independent connection identities.
      ...(syncedFixture(env) ? { revokeExistingGrants: false } : {}),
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

function consentPage(details: ConsentDescription, handle: string, synced: boolean) {
  const clientDomain = details.clientDomain
    ? `Client domain <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : 'This client supplied its own name.';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Activity Logger</title>
<main>
  <h1>Connect to Activity Logger</h1>
  <p>Allow <strong>${escapeHtml(details.clientName)}</strong> to ${synced
    ? 'request approval for synced-text queries? You can also give this connection 30 days of access from a query approval page.'
    : 'read your shared notes?'}</p>
  <p>${clientDomain} Sign-in returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  ${details.redirectIsLoopback ? '<p>Continue if you just started connecting from an app on your computer.</p>' : ''}
  <form method="post">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    <p><label>Owner access code <input name="code" type="password" autocomplete="current-password" maxlength="64"></label></p>
    <button name="decision" value="approve">${synced ? 'Connect' : 'Allow read access'}</button>
    <button name="decision" value="deny">Deny</button>
  </form>
</main>
</html>`;
}
