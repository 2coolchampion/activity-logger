import worker from '../src/index';

const realNow = Date.now.bind(Date);
let clock: number | undefined;
Date.now = () => clock ?? realNow();

// Dedicated loopback entry point for acceptance tests. The deployable Worker
// uses the real clock and does not expose this route.
export default {
  fetch(...args: Parameters<typeof worker.fetch>) {
    const [request] = args;
    if (new URL(request.url).pathname !== '/test/clock') return worker.fetch(...args);
    if (request.method === 'GET') return Response.json(Date.now());
    if (request.method !== 'PUT') return new Response(null, { status: 405 });
    return request.json().then((millis) => {
      if (typeof millis !== 'number' || !Number.isSafeInteger(millis)) return new Response(null, { status: 400 });
      clock = millis;
      return Response.json(clock);
    });
  },
};
