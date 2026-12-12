import { DurableObject } from 'cloudflare:workers';
import { withStore } from './owner-session';
import { credential, deliver, revocation } from './sync-sockets';

export class TenantSyncDurableObject extends DurableObject<Pick<DeployEnv, 'GRAPH_DB'>> {
  private async active(tenant: string, sockets: WebSocket[]) {
    const ids = new Set<string>();
    for (const socket of sockets) {
      const auth = credential.safeParse(socket.deserializeAttachment()).data;
      if (auth) ids.add(auth.connectionId);
    }
    if (!ids.size) return new Map<string, number>();
    // Policy reads must bypass the Hyperdrive query cache.
    return withStore(this.env.GRAPH_DB, (store) =>
      store.transaction((tx) => tx.activeSyncConnections(tenant, [...ids])),
    );
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/revoke') {
      const reason = revocation.safeParse(await request.json().catch(() => null));
      if (!reason.success) return new Response(null, { status: 400 });
      for (const socket of this.ctx.getWebSockets()) deliver(socket, reason.data);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && path === '/notify') {
      const body = await request.json<{ seq?: unknown; tenant?: unknown }>().catch(() => null);
      const seq = body?.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || typeof body?.tenant !== 'string')
        return new Response(null, { status: 400 });
      const last = (await this.ctx.storage.get<number>('latestSeq')) ?? 0;
      if (seq > last) await this.ctx.storage.put('latestSeq', seq);
      const sockets = this.ctx.getWebSockets();
      const active = await this.active(body.tenant, sockets);
      for (const socket of sockets) {
        if (socket.readyState === WebSocket.OPEN) deliver(socket, { seq: seq > last ? seq : undefined, active });
      }
      return new Response(null, { status: 204 });
    }
    if (
      request.method === 'GET' &&
      path === '/ws' &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    ) {
      const tenant = request.headers.get('X-Tenant');
      const auth = credential.safeParse(JSON.parse(request.headers.get('X-Credential') ?? 'null'));
      if (!tenant || !auth.success) return new Response(null, { status: 403 });
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(auth.data);
      const active = await this.active(tenant, [server]);
      const latest = await this.ctx.storage.get<number>('latestSeq');
      if (server.readyState === WebSocket.OPEN) deliver(server, { seq: latest, active });
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response(null, { status: 404 });
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (message === 'ping') socket.send('pong');
  }
  webSocketClose(socket: WebSocket, code: number, reason: string) {
    try {
      socket.close(code, reason);
    } catch {
      // The socket may already be closed after a server-initiated revocation.
    }
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011);
  }
}
