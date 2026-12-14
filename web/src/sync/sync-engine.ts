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
import { clearAllReplicas, loadReplica, partitionChannel, partitionEpoch, PartitionChanged, updateReplica } from './replica-db';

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
  let connectionEpoch = 0;
  // Connectivity changes may still allow a received page to commit. Session changes cannot.
  let sessionEpoch = 0;
  let offlineLatched = false;

  function isOffline() {
    return offlineLatched || (typeof navigator !== 'undefined' && navigator.onLine === false);
  }
  function isActivePartition(expected: State | undefined) {
    return expected && state ? samePartition(expected, state) : expected === state;
  }

  function publish(next = status) {
    if (stopped) return;
    const effective = next === 'Online' && isOffline() ? 'Offline' : next;
    status = effective;
    listen(expired ? undefined : state, expired ? sessionExpired : status);
  }
  function clearReconnectTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function closeSocket() {
    const prev = socket;
    socket = undefined;
    if (!prev) return;
    prev.onopen = prev.onmessage = prev.onclose = null;
    prev.close();
  }
  function disconnect() {
    connectionEpoch++;
    requested = false;
    clearReconnectTimer();
    closeSocket();
  }
  function canContinue(epoch: number) {
    return !stopped && epoch === connectionEpoch && !isOffline();
  }
  function clearView() {
    sessionEpoch++;
    state = undefined;
    expired = false;
    publish('Sign in');
  }
  function forget() {
    disconnect();
    clearView();
  }
  async function commit(
    expected: State | undefined,
    transform: (current: State | undefined) => State | undefined,
    epoch?: number,
  ) {
    const session = sessionEpoch;
    try {
      const updated = await updateReplica(db, expected, transform, epoch);
      if (stopped || session !== sessionEpoch) return;
      state = updated;
      publish();
    } catch (error) {
      if (error instanceof PartitionChanged) {
        if (session !== sessionEpoch) return;
        if (isActivePartition(expected)) forget();
        else if (state) return;
      }
      throw error;
    }
  }
  async function change(fn: (s: State) => State) {
    if (!state) throw new Error('Sign in first.');
    await commit(state, (current) => current && fn(current));
  }
  async function send(path: string, init?: RequestInit) {
    const session = sessionEpoch;
    const connection = connectionEpoch;
    const response = await request(path, { ...init, credentials: 'include', redirect: 'error' });
    // A late authorization failure must not revoke a replacement session.
    if (session !== sessionEpoch || (expired && connection !== connectionEpoch)) return;
    if (response.status === 401 || response.status === 403) {
      if (response.status === 401) {
        // Reauthentication under the same policy can resume the durable outbox.
        expired = true;
        disconnect();
        publish();
      } else {
        forget();
        await clearAllReplicas(db);
      }
      throw new Error('Session expired.');
    }
    if (!response.ok && !(init?.method === 'POST' && [400, 404, 409, 413, 422].includes(response.status)))
      throw new Error('Sync failed.');
    return response;
  }
  async function pull(connection: number) {
    let after = state?.cursor ?? 0;
    while (canContinue(connection)) {
      const expected = state;
      const session = sessionEpoch;
      const epoch = await partitionEpoch(db);
      if (!canContinue(connection)) return;
      const response = await send('/v2/sync?after=' + after);
      if (!response) return;
      const page: SyncPullResponse = await response.json();
      // Commit a received page even if connectivity changed during the request.
      // The IndexedDB partition epoch still fences logout and policy changes.
      if (session !== sessionEpoch || (expired && connection !== connectionEpoch)) return;
      expired = false;
      const changed = expected && !samePartition(expected, page);
      if (changed && expected.tenantId !== page.tenantId) {
        // A different tenant may have its own durable drafts. Bootstrap it
        // in a fresh pass without replacing its replica in this transaction.
        const resume = canContinue(connection) || requested;
        forget();
        requested = resume;
        await commit(expected, () => undefined, epoch);
        return;
      }
      if (changed) {
        // A same-tenant snapshot can replace the policy in one transaction.
        // Hide the previous graph and retire its subscription immediately.
        clearReconnectTimer();
        closeSocket();
        clearView();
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
  async function sync(epoch: number) {
    await pull(epoch);
    while (canContinue(epoch) && !expired && state?.outbox.length) {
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
      if (!response) return;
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
      await pull(epoch);
    }
  }
  function reconnect(subscribeOnly = false) {
    if (stopped || expired || timer !== undefined || !state || isOffline()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped || expired || !state || isOffline()) return;
      if (subscribeOnly) subscribe();
      else void wake();
    }, backoff);
    backoff = Math.min(30000, backoff * 2);
  }
  function subscribe() {
    if (stopped || expired || socket || !state || isOffline()) return;
    if (typeof WebSocket === 'undefined' || typeof location === 'undefined') return;
    const url = new URL('/v2/sync/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    socket = ws;
    ws.onopen = () => {
      if (stopped || expired || socket !== ws || isOffline()) return;
      backoff = 1000;
      void wake();
    };
    ws.onmessage = ({ data }) => {
      if (stopped || expired || socket !== ws || isOffline()) return;
      if (data === 'pong') return;
      const tick = JSON.parse(data);
      if (tick.type === 'sync_tick' && tick.seq > (state?.cursor ?? 0)) void wake();
    };
    ws.onclose = () => {
      if (stopped || expired || socket !== ws) return;
      socket = undefined;
      reconnect(true);
    };
  }
  function wake(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (isOffline()) {
      pauseSync();
      return Promise.resolve();
    }
    requested = true;
    if (!running)
      running = (async () => {
        try {
          // Expiry clears requested. A later wake can queue a sign-in retry
          // even while the expired run is draining.
          // Keep its graph hidden until a successful pull confirms the session.
          do {
            const epoch = connectionEpoch;
            requested = false;
            try {
              await sync(epoch);
              if (stopped || expired) continue;
              if (isOffline()) {
                pauseSync();
                break;
              }
              if (epoch !== connectionEpoch) continue;
              publish('Online');
              subscribe();
            } catch {
              if (stopped || expired || (requested && !isOffline())) continue;
              await refreshCached();
              if (stopped || expired) continue;
              // An online event can also arrive during the cache read.
              if (requested && !isOffline()) continue;
              if (state) {
                publish(isOffline() ? 'Offline' : 'Sync interrupted');
                if (!isOffline()) reconnect();
              } else publish('Sign in');
              return;
            }
          } while (requested && !stopped && !isOffline());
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
    if (!stopped && state === cached) state = current;
  }
  function online() {
    offlineLatched = false;
    clearReconnectTimer();
    backoff = 1000;
    if (!stopped && !expired && !isOffline()) void wake();
  }
  function offline() {
    offlineLatched = true;
    pauseSync();
  }
  function pauseSync() {
    disconnect();
    if (!expired) publish('Offline');
  }
  return {
    wake,
    async start() {
      if (stopped) return;
      channel = partitionChannel(db);
      if (channel) {
        channel.onmessage = ({ data }) => {
          if (data.all || (state && samePartition(state, data))) forget();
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
      sessionEpoch++;
      channel?.close();
      disconnect();
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    },
    async logout() {
      const response = await request('/v2/session/logout', {
        method: 'POST', credentials: 'include', redirect: 'error',
      });
      if (!response.ok && ![401,403].includes(response.status)) throw new Error('Sign out failed.');
      forget();
      await clearAllReplicas(db);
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
      const session = sessionEpoch;
      const connection = connectionEpoch;
      const epoch = await partitionEpoch(db);
      if (session !== sessionEpoch || !isActivePartition(expected) || expired || !canContinue(connection)) return;
      const response = await send(
        '/v2/sync/lazy?' + new URLSearchParams({ entity_id: entity, trait_name: name }),
      );
      if (!response) return;
      const page: { traits: SyncTrait[]; tenantId: string; policyFingerprint: string } =
        await response.json();
      if (stopped || expired || session !== sessionEpoch || !isActivePartition(expected)) return;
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
