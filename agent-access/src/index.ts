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
import { manageShares } from './sharing';

interface Env {
  NOTES: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_ORIGIN: string;
  OWNER_ACCESS_CODE?: string;
  ENABLE_DCR?: string;
}

const readScope = 'notes:read';
const scopes = [readScope, 'offline_access'];
const accessCode = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.PUBLIC_ORIGIN) return new Response('Use the configured service origin.', { status: 400 });
    if (url.pathname === '/health' && request.method === 'GET') return new Response('ok');

    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Origin not allowed.', { status: 403 });
    if (url.pathname === '/sharing/notes' || url.pathname.startsWith('/sharing/notes/')) {
      const code = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!code || !matchesOwnerCode(code, env.OWNER_ACCESS_CODE)) {
        return new Response('Enter the owner access code.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
      }
      return manageShares(request, url, env.NOTES);
    }
    if ((url.pathname === '/mcp' || url.pathname === '/authorize') && !accessCode.test(env.OWNER_ACCESS_CODE ?? '')) {
      return new Response('The owner access code has not been configured.', { status: 503 });
    }

    const provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: {
        async fetch(req, bindings, context) {
          if (new URL(req.url).pathname !== '/mcp') return new Response('Not found.', { status: 404 });
          const auth = (context as OAuthResourceContext<unknown>).auth;
          if (auth.userId !== await ownerId(bindings.OWNER_ACCESS_CODE!)) {
            return new Response('This connection has expired. Sign in again.', {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` },
            });
          }
          if (!auth.scope.includes(readScope)) return insufficientScope(auth, [readScope]);

          const handler = createMcpHandler(() => createNotesServer(bindings.NOTES), {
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
      scopesSupported: scopes,
      requiredScopes: [readScope],
      accessTokenTTL: 15 * 60,
      refreshTokenTTL: 7 * 24 * 60 * 60,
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
      if (authorization.scope.some((scope) => !scopes.includes(scope))) {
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
      return new Response(consentPage(details, pending.handle), { headers: pending.headers });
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
    const scope = [readScope];
    if (approved.request.scope.includes('offline_access')) scope.push('offline_access');
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: await ownerId(expected),
      metadata: {},
      scope,
      props: {},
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

function matchesOwnerCode(code: string, expected?: string) {
  return expected !== undefined && accessCode.test(expected) && accessCode.test(code)
    && crypto.subtle.timingSafeEqual(encoder.encode(code), encoder.encode(expected));
}

async function ownerId(code: string) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(code));
  return `owner-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function consentPage(details: ConsentDescription, handle: string) {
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
  <p>Allow <strong>${escapeHtml(details.clientName)}</strong> to read your shared notes?</p>
  <p>${clientDomain} Sign-in returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  ${details.redirectIsLoopback ? '<p>Continue if you just started connecting from an app on your computer.</p>' : ''}
  <form method="post">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    <p><label>Owner access code <input name="code" type="password" autocomplete="current-password" maxlength="64"></label></p>
    <button name="decision" value="approve">Allow read access</button>
    <button name="decision" value="deny">Deny</button>
  </form>
</main>
</html>`;
}
