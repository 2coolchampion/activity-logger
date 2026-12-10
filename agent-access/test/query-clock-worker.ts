import worker from '../src/query-fixture';

const realNow = Date.now.bind(Date);
let clock: number | undefined;
Date.now = () => clock ?? realNow();

// Dedicated loopback entry point for acceptance tests. The deployable Worker
// uses the real clock and does not expose this route.
export default {
  async fetch(...args: Parameters<typeof worker.fetch>) {
    const [request] = args;
    const path = new URL(request.url).pathname;
    if (path === '/test/clock') {
      if (request.method === 'GET') return Response.json(Date.now());
      if (request.method !== 'PUT') return new Response(null, { status: 405 });
      const millis = await request.json();
      if (typeof millis !== 'number' || !Number.isSafeInteger(millis)) return new Response(null, { status: 400 });
      clock = millis;
      return Response.json(clock);
    }
    return worker.fetch(...args);
  },
};
