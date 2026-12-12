export interface Step0Env {
  STEP0_TEXT_STREAM_ENABLED?: string;
  STEP0_TEXT_STREAMS?: DurableObjectNamespace;
  STEP0_HYPERDRIVE?: Hyperdrive;
  STEP0_POSTGRES_URL?: string;
  STEP0_OWNER_TOKEN?: string;
  STEP0_ALLOWED_ORIGIN?: string;
}

export function handleStep0Request(request: Request, env: Step0Env): Promise<Response> | Response | null {
  if (env.STEP0_TEXT_STREAM_ENABLED !== 'true' || !env.STEP0_TEXT_STREAMS) return null;
  const url = new URL(request.url);
  const match = /^\/v1\/step0\/streams\/([a-zA-Z0-9_-]{1,128})\/(ws|promote|projection|reload|bench)$/.exec(url.pathname);
  if (!match) return null;
  const [, streamId, action] = match;
  if (!streamId || !action) return null;
  const origin = request.headers.get('Origin');
  if (origin && ![url.origin, 'http://127.0.0.1:5173', 'http://localhost:5173', env.STEP0_ALLOWED_ORIGIN].includes(origin)) {
    return new Response('Origin not allowed', { status: 403 });
  }
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Headers', 'Content-Type, X-Step0-Owner-Token');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  url.pathname = '/' + action;
  url.searchParams.set('streamId', streamId);
  const stub = env.STEP0_TEXT_STREAMS.getByName(streamId);
  return stub.fetch(new Request(url, request)).then(response => {
    if (response.webSocket) return response;
    const result = new Response(response.body, response);
    for (const [key, value] of headers) result.headers.set(key, value);
    return result;
  });
}
