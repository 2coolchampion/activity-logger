import { DurableObject } from 'cloudflare:workers';
import { loroEngine } from '@activity-logger/text-stream';
import {
  ActionError,
  ActionForbiddenError,
  ActionValidationError,
  actionRegistry,
  canReadSecrets,
  executeAction,
  sha256Hex,
  type ActionAuthContext,
} from '@activity-logger/core';
import type { PostgresActionStore, StreamJob } from '@activity-logger/core/postgres';
import { withStore } from './owner-session';
import { credential, deliver } from './sync-sockets';
import { notifyTenantSync } from './v2-sync-http';

type Env = Pick<DeployEnv, 'GRAPH_DB' | 'PUBLIC_ORIGIN' | 'TENANT_SYNC'>;
type Peer = { auth: ActionAuthContext; id: string };

export class TextStreamDurableObject extends DurableObject<Env> {
  private async stage(job: StreamJob) {
    await this.ctx.storage.transaction(async (tx) => {
      await tx.put('intent', job);
      await tx.setAlarm(Date.now() + 3000);
    });
  }

  private async flush(store: PostgresActionStore) {
    const job =
      (await this.ctx.storage.get<StreamJob>('outbox')) ?? (await this.ctx.storage.get<StreamJob>('intent'));
    if (!job) return;
    const committed = await store.transaction((tx) =>
      tx.text.flush(job, async (accepted) => {
        await this.ctx.storage.transaction(async (storage) => {
          await storage.put('accepted', { revision: accepted.receipt.revision, snapshot: accepted.snapshot });
          await storage.put('revision', accepted.receipt.revision);
          await storage.put('outbox', accepted);
          await storage.delete('intent');
          await storage.setAlarm(Date.now() + 3000);
        });
      }),
    );
    const seq = store.syncSeq;
    if (committed) {
      store.text.minimumRevision = Math.max(store.text.minimumRevision, job.receipt.revision);
      await this.publishCommit(store, job, seq);
    }
    await this.ctx.storage.delete(['outbox', 'intent']);
    return seq;
  }

  protected async publishCommit(store: PostgresActionStore, job: StreamJob, seq: number | undefined) {
    await notifyTenantSync(this.env, job.auth.tenantId, seq);
    await this.checkPeers(store, job);
  }

  private async authorize(store: PostgresActionStore, { auth, id }: Peer) {
    if (auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now()) throw new ActionForbiddenError();
    const verified = await store.verifyConnectionPolicy(auth);
    if (!canReadSecrets(verified.scopes)) throw new ActionForbiddenError();
    await store.text.parent(verified, id);
    return verified;
  }

  private async checkPeers(store: PostgresActionStore, job?: StreamJob) {
    // Graph visibility commits advance SQL without a new Loro update. Poll
    // once per object on the existing peer alarm, also on outbox replay.
    let state: { revision: number; snapshot?: Uint8Array } | undefined;
    store.text.minimumRevision = (await this.ctx.storage.get<number>('revision')) ?? 0;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const peer = socket.deserializeAttachment();
        const identity = credential.parse(peer);
        state = await store.transaction(async (tx) => {
          const auth = await this.authorize(tx, peer);
          return state ?? tx.text.snapshot(auth, peer.id);
        });
        deliver(socket, { active: new Map([[identity.connectionId, identity.credentialEpoch]]) });
        if (state.revision > store.text.minimumRevision) {
          await this.ctx.storage.put('revision', state.revision);
          store.text.minimumRevision = state.revision;
        }
        if (state.snapshot && (job || peer.revision !== state.revision) && socket.readyState === WebSocket.OPEN) {
          socket.send(state.snapshot);
          socket.send(JSON.stringify({ revision: state.revision }));
          socket.serializeAttachment({ ...peer, revision: state.revision });
        }
      } catch (error) {
        if (error instanceof ActionError && error.code === 'projection_pending') continue;
        if (error instanceof ActionError) socket.close(1008, 'revoked');
        else socket.close(1011, 'Reconnect');
      }
    }
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        await withStore(this.env.GRAPH_DB, async (store) => {
          await this.checkPeers(store);
          try {
            await this.flush(store);
          } catch {
            // Retry the durable intent without suspending peer checks.
          }
        });
      } catch {
        // A failed connection cannot establish that peers are still authorized.
        for (const peer of this.ctx.getWebSockets()) peer.close(1011, 'Reconnect');
      } finally {
        if (
          (await this.ctx.storage.get('outbox')) ||
          (await this.ctx.storage.get('intent')) ||
          this.ctx.getWebSockets().length
        )
          await this.ctx.storage.setAlarm(Date.now() + 3000);
      }
    });
  }

  async fetch(request: Request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const url = new URL(request.url);
        const path = url.pathname;
        const minimum = (await this.ctx.storage.get<number>('revision')) ?? 0;
        if (path === '/check')
          return new Response(null, {
            status: Number(url.searchParams.get('revision')) >= minimum ? 204 : 503,
          });
        return await withStore(this.env.GRAPH_DB, async (store) => {
          store.text.minimumRevision = minimum;
          if (path === '/reconcile') {
            await this.flush(store);
            return new Response(null, { status: 204 });
          }
          if (path === '/ws') {
            const auth: ActionAuthContext = JSON.parse(
              decodeURIComponent(request.headers.get('X-Stream-Auth') ?? ''),
            );
            const id = request.headers.get('X-Entity') ?? '';
            const state = await store.transaction(async (tx) => {
              const verified = await this.authorize(tx, { auth, id });
              return tx.text.snapshot(verified, id);
            });
            if (state.revision > minimum) await this.ctx.storage.put('revision', state.revision);
            const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
            this.ctx.acceptWebSocket(server);
            server.serializeAttachment({
              auth,
              id,
              revision: state.revision,
              connectionId: auth.connection.id,
              expiresAtMs: auth.expiresAtMs,
              credentialEpoch: auth.credentialEpoch,
            });
            const accepted = await this.ctx.storage.get<{ revision: number; snapshot: Uint8Array }>(
              'accepted',
            );
            const doc = loroEngine.create(
              accepted?.revision === state.revision ? accepted.snapshot : state.snapshot,
            );
            try {
              server.send(doc.exportSnapshot());
            } finally {
              doc.dispose();
            }
            server.send(JSON.stringify({ revision: state.revision }));
            if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3000);
            return new Response(null, { status: 101, webSocket: client });
          }
          if (path !== '/action') throw new ActionValidationError();
          const { auth, name, input } = await request.json<{
            auth: ActionAuthContext;
            name: string;
            input: unknown;
          }>();
          if (name !== 'text_read') await this.flush(store);
          store.text.stage = (job) => this.stage(job);
          const result = await executeAction(actionRegistry, name, input, auth, store);
          const seq = name === 'text_read' ? undefined : ((await this.flush(store)) ?? store.syncSeq);
          return Response.json(result, { headers: seq ? { 'X-Sync-Seq': String(seq) } : {} });
        });
      } catch (error) {
        const failure =
          error instanceof ActionError
            ? error
            : new ActionError(503, 'projection_pending', 'Text projection pending.');
        return Response.json({ error: failure.code, message: failure.message }, { status: failure.status });
      }
    });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (typeof message === 'string') return socket.close(1003, 'Binary updates required');
        if (message.byteLength > 512 * 1024) return socket.close(1009, 'Update exceeds 512 KiB');
        const peer: Peer = socket.deserializeAttachment();
        const bytes = new Uint8Array(message);
        const operation_id = 'ws:' + (await sha256Hex(Array.from(bytes).join(',')));
        await withStore(this.env.GRAPH_DB, async (store) => {
          store.text.minimumRevision = (await this.ctx.storage.get<number>('revision')) ?? 0;
          await this.flush(store);
          store.text.stage = (job) => this.stage(job);
          await store.transaction(async (tx) => {
            const verified = await this.authorize(tx, peer);
            await tx.text.edit(verified, { entity_id: peer.id, operation_id, bytes });
          });
          await this.flush(store);
          socket.send(JSON.stringify({ ack: operation_id }));
        });
      } catch (error) {
        if (error instanceof ActionError && error.status === 409)
          return socket.close(4009, 'Edit conflict');
        socket.close(
          error instanceof ActionError && [401, 403, 404].includes(error.status) ? 1008 : 1011,
          'Reconnect',
        );
      }
    });
  }
  webSocketClose(socket: WebSocket) {
    socket.close(1000);
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011);
  }
}
