import OAuthProvider from '@cloudflare/workers-oauth-provider';
import type { AccessEnv } from '../../src/access-worker';
import { ownerId } from '../../src/owner-auth';

// Issue a historical grant into disposable KV before starting the release Worker.
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.hostname !== '127.0.0.1' || url.origin !== env.PUBLIC_ORIGIN) return new Response(null, { status: 404 });
    if (url.pathname === '/health') return new Response('ok');
    const provider = new OAuthProvider<AccessEnv>({
      apiRoute: '/mcp',
      apiHandler: { fetch: () => new Response('historical credential accepted') },
      defaultHandler: {
        async fetch(request, env) {
          const code = env.OWNER_ACCESS_CODE;
          if (!code || new URL(request.url).pathname !== '/authorize') return new Response(null, { status: 404 });
          const authorization = await env.OAUTH_PROVIDER.parseAuthRequest(request);
          const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
            request: authorization,
            userId: await ownerId(code),
            scope: ['notes:read', 'offline_access'],
            metadata: {},
            props: {},
          });
          return Response.redirect(redirectTo, 302);
        },
      },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      scopesSupported: ['notes:read', 'offline_access'],
      resourceMetadata: { resource: `${url.origin}/mcp`, authorization_servers: [url.origin] },
    });
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<AccessEnv>;
