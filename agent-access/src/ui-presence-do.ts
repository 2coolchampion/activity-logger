import { DurableObject } from 'cloudflare:workers';
import { fitPresence, parseHeartbeat, presenceTtlMs, type PresenceSnapshot } from '@activity-logger/core/presence';
import type { PresenceSession } from '@activity-logger/core';

type Tab = Pick<PresenceSession, 'connectionId' | 'credentialEpoch' | 'expiresAtMs'> & {
  tab: string;
  streamerMode?: boolean;
  focusPending?: boolean;
  live?: Pick<PresenceSession, 'snapshot' | 'at' | 'version'>;
};

// Hibernation attachments live exactly as long as the socket. Never persist
// cursor data or use alarms. Discard stale excerpts on the next wake.
function read(socket: WebSocket): Tab | undefined {
  if (socket.readyState !== WebSocket.OPEN) return;
  const state: Tab = JSON.parse(new TextDecoder().decode(socket.deserializeAttachment()));
  if (state.expiresAtMs <= Date.now()) {
    socket.close(1008);
    return;
  }
  // Upgrade existing attachments before dropping stale or superseded snapshots.
  if (state.live) state.streamerMode ??= state.live.snapshot?.streamer_mode !== false;
  if (state.live?.snapshot && Date.now() - state.live.at >= presenceTtlMs) {
    state.live.snapshot = null;
    save(socket, state);
  }
  return state;
}

function save(socket: WebSocket, state: Tab) {
  // Leave room for the serialization envelope under the 2048-byte attachment limit.
  const encoder = new TextEncoder();
  const live = state.live;
  const encode = (snapshot: PresenceSnapshot | null) => encoder.encode(JSON.stringify({
    ...state, live: live && { ...live, snapshot },
  }));
  const snapshot = live?.snapshot
    ? fitPresence(live.snapshot, candidate => encode(candidate).length <= 1950)
    : null;
  socket.serializeAttachment(encode(snapshot).buffer);
}

export class UiPresenceDurableObject extends DurableObject {
  private current() {
    for (const socket of this.ctx.getWebSockets()) {
      const state = read(socket);
      if (state?.live) return { socket, session: {
        connectionId: state.connectionId, credentialEpoch: state.credentialEpoch,
        expiresAtMs: state.expiresAtMs, ...state.live,
      } };
    }
  }

  async active(): Promise<PresenceSession | null> {
    return this.current()?.session ?? null;
  }

  async streamerActive() {
    return this.ctx.getWebSockets().some(socket => read(socket)?.streamerMode === true);
  }

  async captureSession(): Promise<PresenceSession | null> {
    let session: PresenceSession | null = null;
    for (const socket of this.ctx.getWebSockets()) {
      const tab = read(socket);
      if (tab?.streamerMode) return null;
      if (!tab?.live) continue;
      if (session || tab.focusPending || !tab.live.snapshot) return null;
      const { connectionId, credentialEpoch, expiresAtMs, live } = tab;
      session = {
        connectionId, credentialEpoch, expiresAtMs, ...live,
        snapshot: { ...tab.live.snapshot, selection: null, peek: null },
      };
    }
    return session;
  }

  async send(version: string, entity_ids: string[]) {
    const active = this.current();
    if (!active?.session.snapshot || active.session.version !== version) return false;
    try {
      // A focus request is not evidence of the new View. Wait for the
      // foreground tab's next heartbeat before accepting a capture.
      const state = read(active.socket);
      if (!state) return false;
      state.focusPending = true;
      save(active.socket, state);
      active.socket.send(JSON.stringify({ type: 'focus', entity_ids }));
      return true;
    } catch {
      active.socket.close(1011);
      return false;
    }
  }

  async revoke(connectionId: string) {
    for (const socket of this.ctx.getWebSockets())
      if (read(socket)?.connectionId === connectionId) socket.close(1008);
  }

  private update(socket: WebSocket, tab: Tab, snapshot: PresenceSnapshot | null) {
    if (snapshot) {
      // Blur clears focus only. Only this socket's next snapshot can lift its mask.
      tab.streamerMode = snapshot.streamer_mode;
      // A superseded tab must never become active again just because the
      // foreground socket disconnects.
      for (const other of this.ctx.getWebSockets()) {
        if (other === socket) continue;
        const state = read(other);
        if (state?.live) save(other, { ...state, live: undefined });
      }
    }
    tab.focusPending = undefined;
    tab.live = snapshot ? { at: Date.now(), version: crypto.randomUUID(), snapshot } : undefined;
    save(socket, tab);
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    // Only the authenticated Worker can address this per-tenant binding.
    const identity = request.headers.get('X-Tab');
    if (!identity) return new Response(null, { status: 403 });
    const tab: Tab = JSON.parse(identity);
    const existing = () => this.ctx.getWebSockets(tab.tab).find(s => read(s)?.connectionId === tab.connectionId);
    if (url.pathname === '/ws' && request.headers.get('Upgrade') === 'websocket') {
      existing()?.close(1000);
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, [tab.tab]);
      save(server, tab);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/heartbeat' && request.method === 'POST') {
      const beat = parseHeartbeat(await request.text());
      if (!beat) return new Response(null, { status: 400 });
      const socket = existing();
      const state = socket && read(socket);
      if (!socket || !state) return new Response(null, { status: 404 });
      this.update(socket, state, beat.snapshot);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const tab = read(socket);
    if (!tab) return;
    const beat = typeof message === 'string' && parseHeartbeat(message);
    if (!beat) return socket.close(1008);
    this.update(socket, tab, beat.snapshot);
    socket.send('ack');
  }
  webSocketClose(socket: WebSocket) {
    socket.close();
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011);
  }
}
