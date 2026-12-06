import worker from '../../src/index';

// Test-only entry point for verifying HTTPS and non-loopback HTTP origin gates
// against the real release Worker entry point without exposing test routes in production.
export default {
  fetch(...args: Parameters<typeof worker.fetch>) {
    const [request, env, ctx] = args;
    const simulatedOrigin = request.headers.get('X-Test-Origin');
    if (!simulatedOrigin) return worker.fetch(request, env, ctx);
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete('X-Test-Origin');
    const simulatedPublicOrigin = headers.get('X-Test-Public-Origin');
    headers.delete('X-Test-Public-Origin');
    const forwarded = new Request(simulatedOrigin + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.body,
    });
    const nextEnv = simulatedPublicOrigin === null ? env : { ...env, PUBLIC_ORIGIN: simulatedPublicOrigin };
    return worker.fetch(forwarded as typeof request, nextEnv, ctx);
  },
};
