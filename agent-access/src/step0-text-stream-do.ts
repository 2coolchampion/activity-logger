import type {
  SpanPromotionInput, TextStreamDocument, TextStreamEngine, TextStreamProjection, redactProjection,
} from '@activity-logger/text-stream';
import type { Step0Env } from './step0-routes';

type Stored = { snapshot: Uint8Array; revision: number; streamId: string };
type Edit = { startUtf16: number; endUtf16: number; text: string };

function tokenMatches(actual: string | null, expected: string) {
  if (!actual) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(actual), b = encoder.encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// The spike entrypoint supplies the engine and database driver. The regular
// Worker has neither a DO binding nor nodejs_compat.
export abstract class Step0TextStreamDurableObject {
  protected abstract readonly engine: TextStreamEngine;
  protected abstract readonly redact: typeof redactProjection;
  protected abstract projectToPostgres(url: string, streamId: string): Promise<void>;

  protected abstract readPostgres(url: string, streamId: string, full: boolean):
    Promise<(TextStreamProjection & { revision: number }) | null>;
  protected abstract rebuildPostgres(url: string, streamId: string): Promise<void>;

  private readonly state: DurableObjectState;
  private readonly env: Step0Env;
  private streamId = '';
  private current?: TextStreamDocument;
  protected revision = 0;

  constructor(state: DurableObjectState, env: Step0Env) {
    this.state = state;
    this.env = env;
  }

  protected get document() {
    if (!this.current) throw new Error('Stream not loaded');
    return this.current;
  }

  private async load(streamId?: string) {
    const stored = await this.state.storage.get<Stored>('accepted');
    this.streamId = stored?.streamId ?? this.state.id.name ?? streamId ?? '';
    if (!this.streamId) throw new Error('Missing stream id');
    this.revision = stored?.revision ?? 0;
    this.current?.dispose();
    this.current = this.engine.create(stored?.snapshot);
  }

  private get database() {
    return this.env.STEP0_HYPERDRIVE?.connectionString || this.env.STEP0_POSTGRES_URL;
  }

  async alarm() {
    await this.state.blockConcurrencyWhile(async () => {
      if (!this.current) await this.load();
      const url = this.database;
      if (url) await this.projectToPostgres(url, this.streamId);
    });
  }

  private async accept(change: (doc: TextStreamDocument) => void) {
    const doc = this.document;
    const version = doc.version();
    let snapshot: Uint8Array;
    let update: Uint8Array;
    try {
      change(doc);
      doc.project(); // Validate anchors before accepting imported updates.
      snapshot = doc.exportSnapshot();
      update = doc.exportUpdate(version);
    } catch {
      await this.load(this.streamId);
      return new Response('Invalid stream change', { status: 400 });
    }
    const url = this.database;
    const accepted: Stored = { revision: this.revision + 1, streamId: this.streamId, snapshot };
    // Leave a retry scheduled across eviction or a failed database write.
    await this.state.storage.transaction(async tx => {
      await tx.put('accepted', accepted);
      if (url) await tx.setAlarm(Date.now() + 30000);
    });
    this.revision = accepted.revision;
    for (const socket of this.state.getWebSockets()) {
      try { socket.send(update); } catch { socket.close(1011, 'Reconnect'); }
    }
    let projectionPending = false;
    if (url) {
      try {
        await this.projectToPostgres(url, this.streamId);
        await this.state.storage.deleteAlarm();
      } catch {
        projectionPending = true;
      }
    }
    return Response.json({ revision: this.revision, snapshotBytes: snapshot.length, projectionPending });
  }

  webSocketClose(socket: WebSocket) {
    socket.close(1000, "Closed");
  }

  async webSocketMessage(socket: WebSocket, data: ArrayBuffer | string) {
    if (typeof data === 'string') return socket.close(1003, 'Expected binary update');
    await this.state.blockConcurrencyWhile(async () => {
      if (!this.current) await this.load();
      const response = await this.accept(doc => doc.applyUpdate(new Uint8Array(data)));
      if (!response.ok) socket.close(1007, 'Invalid update');
    });
  }

  fetch(request: Request) {
    const url = new URL(request.url);
    const action = url.pathname;
    const token = this.env.STEP0_OWNER_TOKEN;
    const owner = !!token && tokenMatches(request.headers.get('X-Step0-Owner-Token'), token);
    // Browser WebSockets cannot set arbitrary headers. Accept the credential
    // as a second offered protocol and only echo the public protocol name.
    const protocols = request.headers.get('Sec-WebSocket-Protocol')?.split(',').map(p => p.trim());
    const browser = action === '/ws' && !!token && protocols?.includes('step0') &&
      protocols.some(p => tokenMatches(p, 'step0-owner.' + token));
    if (action !== '/projection' && !owner && !browser) return new Response('Forbidden', { status: 403 });
    const read = action === '/projection' || action === '/ws' || (action === '/bench' && request.method === 'GET');
    if (request.method !== (read ? 'GET' : 'POST')) return new Response(null, { status: 405 });

    return this.state.blockConcurrencyWhile(async () => {
      if (!this.current || action === '/reload') await this.load(url.searchParams.get('streamId') ?? undefined);
      const database = this.database;
      if (database && action === '/reload' && this.revision > 0) {
        await this.rebuildPostgres(database, this.streamId);
      }
      if (action === '/projection') {
        const full = owner && url.searchParams.get('scope') === 'graph:read-secret';
        if (database) {
          if (!this.revision) return Response.json({ revision: 0, plainText: '', spans: [] });
          const projected = await this.readPostgres(database, this.streamId, full);
          // Never serve an older projection that may lack a newly accepted secret.
          if (projected?.revision !== this.revision) return new Response('Projection pending', { status: 503 });
          return Response.json(projected);
        }
        const data = this.document.project();
        return Response.json({ revision: this.revision, ...(full ? data : this.redact(data)) });
      }
      if (action === '/ws') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 });
        const [client, server] = Object.values(new WebSocketPair());
        if (!client || !server) throw new Error('Missing socket');
        this.state.acceptWebSocket(server);
        server.send(this.document.exportSnapshot());
        return new Response(null, { status: 101, webSocket: client,
          headers: browser ? { 'Sec-WebSocket-Protocol': 'step0' } : {} });
      }
      if (action === '/reload' || (action === '/bench' && read)) {
        return Response.json({ revision: this.revision, snapshotBytes: this.document.exportSnapshot().length });
      }
      if (action === '/promote') {
        const input = await request.json<SpanPromotionInput & { baseRevision: number }>().catch(() => null);
        if (input && input.baseRevision !== this.revision) return new Response('Stale selection', { status: 409 });
        if (input) return this.accept(doc => doc.promote(input));
      }
      if (action === '/bench') {
        const edit = await request.json<Edit>().catch(() => null);
        if (edit) return this.accept(doc => doc.replace(edit.startUtf16, edit.endUtf16, edit.text));
      }
      return new Response('Invalid request', { status: 400 });
    });
  }
}
