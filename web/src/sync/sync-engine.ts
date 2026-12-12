import {
  applyPull,
  emptyReplica,
  samePartition,
  hydrateLazy,
  recordKey,
  acknowledge,
  rejectEdit,
  enqueue,
  resolveEdit,
  type SyncReplicaState,
  type SyncTrait,
  type SyncPullResponse,
  type OutboxItem,
} from '@activity-logger/core/sync';
import { updateReplica } from './replica-db';

type State = SyncReplicaState;
type Listener = (state: State | undefined, status: string) => void;

export function createSyncEngine(
  db: IDBDatabase,
  initial: State | undefined,
  listen: Listener,
  request: typeof fetch = fetch,
) {
  let state = initial;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let status = 'Offline';
  let running: Promise<void> | undefined;
  let requested = false;
  let backoff = 1000;
  function publish(next = status) {
    status = next;
    if (!stopped) listen(state, status);
  }
  async function change(fn: (s: State) => State) {
    if (!state) throw new Error('Sign in first.');
    state = await updateReplica(db, state, (current) => current && fn(current));
    publish();
  }
  async function send(path: string, init?: RequestInit) {
    const response = await request(path, { ...init, credentials: 'include', redirect: 'error' });
    if (response.status === 401 || response.status === 403) {
      await updateReplica(db, state, () => undefined);
      state = undefined;
      socket?.close();
      publish('Sign in');
      throw new Error('Session expired.');
    }
    if (!response.ok && !(init?.method === 'POST' && [404, 409].includes(response.status)))
      throw new Error('Sync failed.');
    return response;
  }
  async function pull() {
    let after = state?.cursor ?? 0;
    while (!stopped) {
      const response = await send('/v2/sync?after=' + after);
      const page: SyncPullResponse = await response.json();
      if (state && !samePartition(state, page)) socket?.close();
      if (page.mode === 'delta' && (!state || !samePartition(state, page) || page.refreshSnapshot)) {
        if (state && !samePartition(state, page)) {
          state = await updateReplica(db, state, () => emptyReplica(page.tenantId, page.policyFingerprint));
          publish();
        }
        after = 0;
        continue;
      }
      state = await updateReplica(db, state, (current) =>
        applyPull(current ?? emptyReplica(page.tenantId, page.policyFingerprint), page),
      );
      publish();
      if (!state || page.mode === 'snapshot' || state.cursor >= page.latestSeq) return;
      after = state.cursor;
    }
  }
  async function sync() {
    await pull();
    while (!stopped && state?.outbox.length) {
      const item = state.outbox[0];
      const response = await send('/v2/actions/' + item.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...item.input,
          operation_id: item.operationId,
          base_revision: item.baseRevision,
        }),
      });
      const result = await response.json();
      if ((response.status === 404 || result.status === 'not_found') && item.action === 'trait_put') {
        // Treat deletion and loss of visibility identically. Retain the local
        // draft until the owner decides whether to discard or recreate it.
        await change((s) =>
          rejectEdit(s, item.operationId, {
            recordKey: recordKey(item.input),
            entityId: String(item.input.entity_id),
            expectedBaseRevision: item.baseRevision ?? 0,
            currentRevision: 0,
            serverSnapshot: null,
          }),
        );
      } else if (response.status === 409 && result.details) {
        await change((s) => rejectEdit(s, item.operationId, result.details));
      } else if (response.ok && result.status !== 'not_found' && result.status !== 'conflict') {
        await change((s) => acknowledge(s, item.operationId));
      } else throw new Error('Write was rejected.');
      await pull();
    }
  }
  function reconnect(subscribeOnly = false) {
    if (stopped || timer || !state || !navigator.onLine) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (subscribeOnly) subscribe();
      else void wake();
    }, backoff);
    backoff = Math.min(30000, backoff * 2);
  }
  function subscribe() {
    if (stopped || socket || !state || typeof WebSocket === 'undefined' || typeof location === 'undefined')
      return;
    const url = new URL('/v2/sync/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.onopen = () => {
      backoff = 1000;
      void wake();
    };
    socket.onmessage = ({ data }) => {
      if (data === 'pong') return;
      const tick = JSON.parse(data);
      if (tick.type === 'sync_tick' && tick.seq > (state?.cursor ?? 0)) void wake();
    };
    socket.onclose = () => {
      socket = undefined;
      reconnect(true);
    };
  }
  function wake(): Promise<void> {
    if (stopped || navigator.onLine === false) {
      publish('Offline');
      return Promise.resolve();
    }
    requested = true;
    if (!running)
      running = (async () => {
        try {
          while (requested && !stopped) {
            requested = false;
            await sync();
            publish('Online');
            subscribe();
          }
        } catch {
          if (state) {
            publish(navigator.onLine === false ? 'Offline' : 'Sync interrupted');
            reconnect();
          } else publish('Sign in');
        } finally {
          running = undefined;
        }
      })();
    return running;
  }
  function offline() {
    socket?.close();
    publish('Offline');
  }
  return {
    wake,
    start() {
      window.addEventListener('online', wake);
      window.addEventListener('offline', offline);
      publish();
      void wake();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', offline);
    },
    async edit(item: OutboxItem) {
      await change((s) => enqueue(s, item));
      await wake();
    },
    async keepServer(id: string) {
      await change((s) => resolveEdit(s, id));
      await wake();
    },
    async applyLocalOnLatest(id: string) {
      await change((s) => resolveEdit(s, id, crypto.randomUUID()));
      await wake();
    },
    async loadLazy(entity: string, name: string) {
      const response = await send(
        '/v2/sync/lazy?' + new URLSearchParams({ entity_id: entity, trait_name: name }),
      );
      const page: { traits: SyncTrait[]; tenantId: string; policyFingerprint: string } =
        await response.json();
      if (state && samePartition(state, page)) await change((s) => hydrateLazy(s, page.traits));
      else {
        if (state) {
          state = await updateReplica(db, state, () => emptyReplica(page.tenantId, page.policyFingerprint));
          publish();
        }
        await wake();
      }
    },
  };
}
