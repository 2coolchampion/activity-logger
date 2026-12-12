import { DurableObject } from 'cloudflare:workers';

function tick(seq: number) {
  return JSON.stringify({ type: 'sync_tick', seq });
}
export class TenantSyncDurableObject extends DurableObject {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/notify') {
      const body = await request.json<{ seq?: unknown }>().catch(() => null);
      const seq = body?.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1)
        return new Response(null, { status: 400 });
      const last = (await this.ctx.storage.get<number>('latestSeq')) ?? 0;
      if (seq > last) {
        await this.ctx.storage.put('latestSeq', seq);
        for (const socket of this.ctx.getWebSockets()) {
          try {
            socket.send(tick(seq));
          } catch {
            socket.close(1011);
          }
        }
      }
      return new Response(null, { status: 204 });
    }
    if (
      request.method === 'GET' &&
      path === '/ws' &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    ) {
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      const latest = await this.ctx.storage.get<number>('latestSeq');
      if (latest) server.send(tick(latest));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response(null, { status: 404 });
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (message === 'ping') socket.send('pong');
  }
  webSocketClose(socket: WebSocket) {
    socket.close();
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011);
  }
}
