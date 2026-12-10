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
import { createNotesServer } from './notes';
import { escapeHtml, labelHasControlCharacters, matchesOwnerCode, ownerCodePattern, ownerId } from './owner-auth';
import { manageShares } from './sharing';
import { reviewSyncedQuery } from './synced-approval';
import { manageSyncedReadGrants } from './synced-grant-management';
import { createSyncedQueryServer } from './synced-query';
import {
  approvalPath, grantPath, syncedScope, syncedWriteScope, type Connection, type SyncedJournal,
} from './synced-query-store';

// Secrets, local overrides, and the helper injected by OAuthProvider are not Wrangler bindings.
export type AccessEnv = Pick<DeployEnv | LocalEnv | QueryFixtureEnv, 'NOTES' | 'OAUTH_KV' | 'PUBLIC_ORIGIN'> & {
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_ACCESS_CODE?: string;
  ENABLE_DCR?: string;
};

type SyncedAccess = SyncedJournal & { mode: 'release' | 'fixture' };

const readScope = 'notes:read';
const offlineScope = 'offline_access';
const syncedCredentialIdleSeconds = 31 * 24 * 60 * 60;

type RequestedScopes =
  | { mode: 'legacy'; read: true; write: false }
  | { mode: 'synced'; read: boolean; write: boolean };

function advertisedReadScope(sync: SyncedAccess | undefined) {
  return sync ? syncedScope : readScope;
}

function allowedScopes(sync: SyncedAccess | undefined) {
  return sync ? [readScope, syncedScope, syncedWriteScope, offlineScope] : [readScope, offlineScope];
}

function requestedScopes(scopes: string[], sync: SyncedAccess | undefined): RequestedScopes | null {
  const wantsSyncedRead = scopes.includes(syncedScope);
  const wantsSyncedWrite = scopes.includes(syncedWriteScope);
  const wantsLegacy = scopes.includes(readScope);
  if ((wantsLegacy && (wantsSyncedRead || wantsSyncedWrite)) ||
      scopes.some((scope) => !allowedScopes(sync).includes(scope))) return null;
  if (wantsSyncedRead || wantsSyncedWrite) {
    return { mode: 'synced', read: wantsSyncedRead, write: wantsSyncedWrite };
  }
  if (wantsLegacy) return { mode: 'legacy', read: true, write: false };
  return sync ? { mode: 'synced', read: true, write: false } : { mode: 'legacy', read: true, write: false };
}

export function createAccessWorker<Env extends AccessEnv>(
  resolveSync: (env: Env) => SyncedAccess | undefined | Promise<SyncedAccess | undefined>,
  fixtureRoute?: (
    request: Parameters<NonNullable<ExportedHandler<Env>['fetch']>>[0], env: Env, sync: SyncedJournal,
  ) => Promise<Response> | undefined,
) {
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.origin !== env.PUBLIC_ORIGIN) return new Response('Use the configured service origin.', { status: 400 });
      if (url.pathname === '/health' && request.method === 'GET') return new Response('ok');

      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return new Response('Origin not allowed.', { status: 403 });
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
      if (url.pathname === '/sharing/notes' || url.pathname.startsWith('/sharing/notes/')) {
        const code = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        if (!code || !matchesOwnerCode(code, env.OWNER_ACCESS_CODE)) {
          return new Response('Enter the owner access code.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
        }
        return manageShares(request, url, env.NOTES);
      }
      const configuredOwnerCode = ownerCode && ownerCodePattern.test(ownerCode) ? ownerCode : undefined;
      if ((url.pathname === '/mcp' || url.pathname === '/authorize') && !configuredOwnerCode) {
        return new Response('The owner access code has not been configured.', { status: 503 });
      }

      const provider = new OAuthProvider<Env>({
        apiRoute: '/mcp',
        apiHandler: {
          async fetch(req, bindings, context) {
            if (new URL(req.url).pathname !== '/mcp') return new Response('Not found.', { status: 404 });
            if (!configuredOwnerCode) return new Response('The owner access code has not been configured.', { status: 503 });
            const { auth, props } = context as OAuthResourceContext<{
              connection?: Connection;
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
            const syncedRead = auth.scope.includes(syncedScope);
            const syncedWrite = auth.scope.includes(syncedWriteScope);
            const synced = syncedRead || syncedWrite;
            const legacy = auth.scope.includes(readScope);
            const connection = props?.connection;
            const wrongReleaseJournal = sync?.mode === 'release' && props?.syncedJournal !== sync.journal;
            const syncedServer = synced && !legacy && sync && connection && !wrongReleaseJournal
              ? () => createSyncedQueryServer(sync, url.origin, owner, connection, props?.credentialExpiresAtMs ?? null, {
                canRead: syncedRead,
                canWrite: syncedWrite,
              })
              : undefined;
            if (synced && !syncedServer) {
              return insufficientScope(auth, [syncedWrite && !syncedRead ? syncedWriteScope : syncedScope]);
            }
            if (!synced && !legacy) return insufficientScope(auth, [readScope]);
            const handler = createMcpHandler(syncedServer ?? (() => createNotesServer(bindings.NOTES)), {
              maxRequestBodySize: syncedWrite ? 640 * 1024 : 64 * 1024,
            });
            return handler.fetch(req);
          },
        },
        defaultHandler: { fetch: (req, bindings) => consent(req, bindings, sync) },
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        clientRegistrationEndpoint: env.ENABLE_DCR === 'true' ? '/oauth/register' : undefined,
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: allowedScopes(sync),
        requiredScopes: [advertisedReadScope(sync)],
        accessTokenTTL: 15 * 60,
        refreshTokenTTL: 7 * 24 * 60 * 60,
        tokenExchangeCallback: sync ? ({ scope, requestedScope, props }) => {
          if ((!scope.includes(syncedScope) && !scope.includes(syncedWriteScope)) ||
              !requestedScope.includes(offlineScope) || !props?.connection) return;
          // Renew connection identity independently of read permission. Its idle
          // window covers a late owner approval after the most recent access token.
          // Certify only an access token issued with that refresh window.
          const credentialExpiresAtMs = (Math.floor(Date.now() / 1000) + syncedCredentialIdleSeconds) * 1000;
          return {
            accessTokenProps: { connection: props.connection, syncedJournal: props.syncedJournal, credentialExpiresAtMs },
            refreshTokenTTL: syncedCredentialIdleSeconds,
            refreshTokenIdleTTL: syncedCredentialIdleSeconds,
          };
        } : undefined,
        resourceMetadata: { resource: `${url.origin}/mcp`, authorization_servers: [url.origin] },
      });
      return provider.fetch(request, env, ctx);
    },
  } satisfies ExportedHandler<Env>;
}

async function consent(request: Request, env: AccessEnv, sync: SyncedAccess | undefined) {
  if (new URL(request.url).pathname !== '/authorize') return new Response('Not found.', { status: 404 });
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === 'GET') {
      const authorization = await oauth.parseAuthRequest(request);
      const requested = requestedScopes(authorization.scope, sync);
      if (!requested) {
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
      return new Response(consentPage(details, pending.handle, requested), { headers: pending.headers });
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
    const requested = requestedScopes(approved.request.scope, sync);
    if (!requested) {
      return new Response('This sign-in scope is unavailable.', { status: 400 });
    }
    const synced = requested.mode === 'synced';
    const scope: string[] = [];
    if (requested.mode === 'legacy') {
      scope.push(readScope);
    } else {
      if (requested.read) scope.push(syncedScope);
      if (requested.write || form.get('grant_write') === '1') scope.push(syncedWriteScope);
    }
    if (approved.request.scope.includes(offlineScope)) scope.push(offlineScope);
    let connection: Connection | undefined;
    if (synced) {
      const details = await oauth.describeConsent(approved.request);
      const id = crypto.randomUUID();
      const clientName = details.clientName.slice(0, 100);
      connection = {
        id,
        clientName,
        ownerLabel,
        label: ownerLabel ? `${ownerLabel} (${clientName})` : `${clientName} · ${id.slice(0, 8)}`,
      };
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: await ownerId(code),
      metadata: {},
      scope,
      props: synced ? { connection, ...(sync?.mode === 'release' ? { syncedJournal: sync.journal } : {}) } : {},
      // Two consented grants for the same harness client must have independent connection identities.
      ...(sync ? { revokeExistingGrants: false } : {}),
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

function consentPage(details: ConsentDescription, handle: string, requested: RequestedScopes) {
  const clientDomain = details.clientDomain
    ? `Client domain <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : 'This client supplied its own name.';
  const synced = requested.mode === 'synced';
  const permissionText = requested.mode === 'legacy'
    ? 'read your shared notes?'
    : requested.write && requested.read
      ? 'create and edit text notes in your synced journal and request approval for synced-text queries? You can also give this connection 30 days of read access from a query approval page.'
      : requested.write
        ? 'create and edit text notes in your synced journal? This connection will not be able to read existing notes.'
        : 'request approval for synced-text queries? You can also give this connection 30 days of access from a query approval page.';
  const approveLabel = requested.mode === 'legacy'
    ? 'Allow read access'
    : requested.write
      ? 'Allow write access'
      : 'Connect';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Activity Logger</title>
<main>
  <h1>Connect to Activity Logger</h1>
  <p>Allow <strong>${escapeHtml(details.clientName)}</strong> to ${permissionText}</p>
  ${requested.write ? '<p><strong>Write permission requested:</strong> This connection will be able to create and edit text notes attributed to this connection.</p>' : ''}
  <p>${clientDomain} Sign-in returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  ${details.redirectIsLoopback ? '<p>Continue if you just started connecting from an app on your computer.</p>' : ''}
  <form method="post">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    ${synced ? '<p><label>Connection or device label (optional) <input name="connection_label" type="text" maxlength="120" placeholder="e.g. MacBook Air"></label></p>' : ''}
    ${synced && !requested.write ? '<p><label><input name="grant_write" type="checkbox" value="1"> Allow creating and editing synced notes (notes:synced-write)</label></p>' : ''}
    <p><label>Owner access code <input name="code" type="password" autocomplete="current-password" maxlength="64"></label></p>
    <button name="decision" value="approve">${approveLabel}</button>
    <button name="decision" value="deny">Deny</button>
  </form>
</main>
</html>`;
}
