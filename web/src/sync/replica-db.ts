import { samePartition, type SyncReplicaState } from '@activity-logger/core/sync';

export function openReplica(name = 'activity-graph') {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('replicas', { keyPath: ['tenantId', 'policyFingerprint'] });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export function loadReplica(db: IDBDatabase, tenant: string, fingerprint: string) {
  return new Promise<SyncReplicaState | undefined>((resolve, reject) => {
    const req = db.transaction('replicas').objectStore('replicas').get([tenant, fingerprint]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Serialize read/modify/write across tabs. Never resurrect a revoked partition
// from a delayed pull, acknowledgement or lazy response.
export function updateReplica(
  db: IDBDatabase,
  expected: SyncReplicaState | undefined,
  change: (current: SyncReplicaState | undefined) => SyncReplicaState | undefined,
) {
  return new Promise<SyncReplicaState | undefined>((resolve, reject) => {
    const tx = db.transaction('replicas', 'readwrite');
    const store = tx.objectStore('replicas');
    // Each tenant has at most one active policy. A new session without a
    // cached cursor can still recover its own outbox after a browser restart.
    const initial = expected ? undefined : change(undefined);
    const tenant = expected?.tenantId ?? initial?.tenantId;
    if (!tenant) {
      resolve(undefined);
      return;
    }
    const range = IDBKeyRange.bound([tenant], [tenant, []]);
    const read = store.openCursor(range);
    let result: SyncReplicaState | undefined;
    read.onsuccess = () => {
      const current: SyncReplicaState | undefined = read.result?.value;
      if (expected && (!current || !samePartition(expected, current))) {
        tx.abort();
        return;
      }
      result = current ? change(current) : initial;
      if (!result || !current || !samePartition(current, result)) store.delete(range);
      if (result) store.put(result);
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error('Session changed.'));
  });
}
