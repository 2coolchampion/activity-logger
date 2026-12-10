import worker from '../src/query-fixture';

const realNow = Date.now.bind(Date);
let clock: number | undefined;
let uploadRead = false;
Date.now = () => clock ?? realNow();

// Dedicated loopback entry point for acceptance tests. The deployable Worker
// uses the real clock and does not expose this route.
export default {
  async fetch(...args: Parameters<typeof worker.fetch>) {
    const [request, env, ctx] = args;
    const path = new URL(request.url).pathname;
    if (path === '/test/clock') {
      if (request.method === 'GET') return Response.json(Date.now());
      if (request.method !== 'PUT') return new Response(null, { status: 405 });
      const millis = await request.json();
      if (typeof millis !== 'number' || !Number.isSafeInteger(millis)) return new Response(null, { status: 400 });
      clock = millis;
      return Response.json(clock);
    }
    if (path === '/test/upload-read' && request.method === 'GET') return Response.json(uploadRead);
    if (path === '/sharing/notes' && request.method === 'PUT' && request.headers.has('x-fixture-observe-upload')) {
      if (!request.body) throw new Error('Expected a body to observe');
      const reader = request.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const part = await reader.read();
          if (part.done) controller.close();
          else {
            uploadRead = true;
            controller.enqueue(part.value);
          }
        },
        cancel(reason) { return reader.cancel(reason); },
      }, { highWaterMark: 0 });
      return worker.fetch(new Request(request, { body }), env, ctx);
    }
    return worker.fetch(...args);
  },
};
