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
import { loadReplica, partitionChannel, partitionEpoch, PartitionChanged, updateReplica } from './replica-db';

export const sessionExpired = 'Session expired — sign in to resume';
type State = SyncReplicaState;
type Listener = (state: State | undefined, status: string) => void;

export function createSyncEngine(
  db: IDBDatabase,
  initial: State | undefined,
  listen: Listener,
  request: typeof fetch = fetch,
) {
  let state = initial;
  let channel: BroadcastChannel | undefined;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let expired = false;
  let status = 'Offline';
  let running: Promise<void> | undefined;
  let requested = false;
  let backoff = 1000;
  function publish(next = status) {
    status = next;
    if (!stopped) listen(expired ? undefined : state, expired ? sessionExpired : status);
  }
  function forget() {
    state = undefined;
    expired = false;
    clearTimeout(timer);
    timer = undefined;
    socket?.close();
    publish('Sign in');
  }
  async function commit(
    expected: State | undefined,
    transform: (current: State | undefined) => State | undefined,
    epoch?: number,
  ) {
    try {
      state = await updateReplica(db, expected, transform, epoch);
      publish();
    } catch (error) {
      if (error instanceof PartitionChanged) forget();
      throw error;
    }
  }
  async function change(fn: (s: State) => State) {
    if (!state) throw new Error('Sign in first.');
    await commit(state, (current) => current && fn(current));
  }
  async function send(path: string, init?: RequestInit) {
    const expected = state;
    const response = await request(path, { ...init, credentials: 'include', redirect: 'error' });
    if (response.status === 401 || response.status === 403) {
      if (response.status === 401) {
        // Reauthentication under the same policy can resume the durable outbox.
        expired = true;
        clearTimeout(timer);
        timer = undefined;
        socket?.close();
        publish();
      } else {
        forget();
        await updateReplica(db, expected, () => undefined);
      }
      throw new Error('Session expired.');
    }
    if (!response.ok && !(init?.method === 'POST' && [400, 404, 409, 413, 422].includes(response.status)))
      throw new Error('Sync failed.');
    return response;
  }
  async function pull() {
    let after = state?.cursor ?? 0;
    while (!stopped) {
      const expected = state;
      const epoch = await partitionEpoch(db);
      const response = await send('/v2/sync?after=' + after);
      const page: SyncPullResponse = await response.json();
      expired = false;
      const changed = expected && !samePartition(expected, page);
      if (changed) {
        forget();
        // A different tenant may have its own durable drafts. Bootstrap it
        // separately so the previous tenant's transaction cannot replace them.
        if (expected.tenantId !== page.tenantId) {
          await commit(expected, () => undefined, epoch);
          after = 0;
          continue;
        }
      }
      if (page.mode === 'delta' && (!expected || changed || page.refreshSnapshot)) {
        if (changed) await commit(expected, () => emptyReplica(page.tenantId, page.policyFingerprint), epoch);
        after = 0;
        continue;
      }
      await commit(
        expected,
        (current) => applyPull(current ?? emptyReplica(page.tenantId, page.policyFingerprint), page),
        epoch,
      );
      if (!state || page.mode === 'snapshot' || state.cursor >= page.latestSeq) return;
      after = state.cursor;
    }
  }
  async function sync() {
    await pull();
    while (!stopped && state?.outbox.length) {
      const item = state.outbox.find((entry) => entry.status !== 'rejected');
      if (!item) break;
      const sentAt = state.cursor;
      const response = await send('/v2/actions/' + item.action + '?sync=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...item.input,
          operation_id: item.operationId,
          ...(item.action === 'schema_apply'
            ? { base_version: item.baseRevision ?? item.input.base_version ?? 0 }
            : { base_revision: item.baseRevision }),
        }),
      });
      if ([400, 413, 422].includes(response.status)) {
        const failure = await response.json().catch(() => null);
        const error = typeof failure?.message === 'string' ? failure.message : 'Invalid action input.';
        await change((s) => ({
          ...s,
          outbox: s.outbox.map((entry) => entry.operationId === item.operationId
            ? { ...entry, status: 'rejected', error }
            : entry),
        }));
        continue;
      }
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
        await change((s) => rejectEdit(s, item.operationId, result.details, sentAt));
      } else if (response.ok && result.status !== 'not_found' && result.status !== 'conflict') {
        await change((s) => acknowledge(s, item.operationId));
      } else throw new Error('Write was rejected.');
      await pull();
    }
  }
  function reconnect(subscribeOnly = false) {
    if (stopped || expired || timer || !state || !navigator.onLine) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (subscribeOnly) subscribe();
      else void wake();
    }, backoff);
    backoff = Math.min(30000, backoff * 2);
  }
  function subscribe() {
    if (stopped || expired || socket || !state || typeof WebSocket === 'undefined' || typeof location === 'undefined')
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
          if (expired) return;
          await refreshCached();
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
  async function refreshCached() {
    const cached = state;
    if (!cached) return;
    const current = await loadReplica(db, cached.tenantId, cached.policyFingerprint).catch(() => undefined);
    if (state === cached) state = current;
  }
  function online() {
    if (!expired) void wake();
  }
  function offline() {
    socket?.close();
    publish('Offline');
  }
  return {
    wake,
    async start() {
      channel = partitionChannel(db);
      if (channel) {
        channel.onmessage = ({ data }) => {
          if (state && samePartition(state, data)) forget();
        };
      }
      await refreshCached();
      if (stopped) return;
      window.addEventListener('online', online);
      window.addEventListener('offline', offline);
      publish();
      void wake();
    },
    stop() {
      stopped = true;
      channel?.close();
      clearTimeout(timer);
      socket?.close();
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    },
    async logout() {
      const expected = state;
      const response = await request('/v2/session/logout', {
        method: 'POST', credentials: 'include', redirect: 'error',
      });
      if (!response.ok && response.status !== 401) throw new Error('Sign out failed.');
      forget();
      if (expected) await updateReplica(db, expected, () => undefined);
    },
    async edit(item: OutboxItem) {
      await change((s) => enqueue(s, item));
      await wake();
    },
    async discardRejected(id: string) {
      await change((s) => ({
        ...s,
        outbox: s.outbox.filter((entry) => entry.operationId !== id || entry.status !== 'rejected'),
      }));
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
      const expected = state;
      const epoch = await partitionEpoch(db);
      const response = await send(
        '/v2/sync/lazy?' + new URLSearchParams({ entity_id: entity, trait_name: name }),
      );
      const page: { traits: SyncTrait[]; tenantId: string; policyFingerprint: string } =
        await response.json();
      if (expected && samePartition(expected, page))
        await commit(expected, (s) => s && hydrateLazy(s, page.traits), epoch);
      else {
        if (expected) {
          forget();
          await commit(expected, () => undefined, epoch);
        }
        await wake();
      }
    },
  };
}
