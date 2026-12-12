// Loaded beside the dry-run bundle by workerd test.
import worker from './step0-entry.js';
import { workload } from './workload.js';
export { Step0TextStreamDurableObject } from './step0-entry.js';

function receive(socket) {
  return new Promise((resolve, reject) => {
    socket.addEventListener('message', event => {
      if (event.data instanceof ArrayBuffer) resolve(event.data);
      else reject(new Error('Expected binary WebSocket frame'));
    }, { once: true });
  });
}

export default {
  async test(controller, env, ctx) {
    function call(path, init, stream = 'test') {
      const url = 'https://local.test/v1/step0/streams/' + stream + '/' + path;
      return worker.fetch(new Request(url, init), env, ctx);
    }
    const result = await workload(call, 'owner');
    console.log('Verified 100 edit/promote/reload cycles', result);

    for (const invalid of ['owne', 'ownex', 'ownerx']) {
      const header = await call('bench', { headers: { 'X-Step0-Owner-Token': invalid } });
      const browser = await call('ws', {
        headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'step0, step0-owner.' + invalid },
      });
      if (header.status !== 403 || browser.status !== 403) throw new Error('Invalid owner token accepted');
    }

    async function connect(stream) {
      const response = await call('ws', {
        headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'step0, step0-owner.owner' },
      }, stream);
      const socket = response.webSocket;
      socket.binaryType = "arraybuffer";
      const first = receive(socket);
      socket.accept();
      return { socket, snapshot: await first };
    }
    const source = await connect('test');
    const a = await connect('other');
    const b = await connect('other');
    const received = receive(b.socket);
    a.socket.send(source.snapshot);
    const update = await received;
    if (!update.byteLength) throw new Error('Empty update');
    const projection = await (await call('projection', {}, 'other')).json();
    if (projection.plainText !== '[REDACTED]č'.repeat(100)) throw new Error('Missing secret markers after WS sync');
    for (const { socket } of [source, a, b]) socket.close(1000, "Done");
    console.log('Verified binary snapshot, fan-out and redacted projection');
  },
};
