import { samePartition, type SyncReplicaState } from '@activity-logger/core/sync';

export function openReplica(name = 'activity-graph') {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('replicas'))
        request.result.createObjectStore('replicas', { keyPath: ['tenantId', 'policyFingerprint'] });
      request.result.createObjectStore('session');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}

export function loadReplica(db: IDBDatabase, tenant: string, fingerprint: string) {
  return new Promise<SyncReplicaState | undefined>((resolve, reject) => {
    const req = db.transaction('replicas').objectStore('replicas').get([tenant, fingerprint]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class PartitionChanged extends Error {}

// A bootstrap does not yet know its tenant. Fence its response against any
// partition replacement committed since the request started.
export function partitionEpoch(db: IDBDatabase) {
  return new Promise<number>((resolve, reject) => {
    const req = db.transaction('session').objectStore('session').get('epoch');
    req.onsuccess = () => resolve(req.result ?? 0);
    req.onerror = () => reject(req.error);
  });
}

export function partitionChannel(db: IDBDatabase) {
  return typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(db.name + ':partition');
}

// Serialize read/modify/write across tabs. Never resurrect a revoked partition
// from a delayed pull, acknowledgement or lazy response.
export function updateReplica(
  db: IDBDatabase,
  expected: SyncReplicaState | undefined,
  change: (current: SyncReplicaState | undefined) => SyncReplicaState | undefined,
  expectedEpoch?: number,
) {
  return new Promise<SyncReplicaState | undefined>((resolve, reject) => {
    const tx = db.transaction(['replicas', 'session'], 'readwrite');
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
    const session = tx.objectStore('session');
    const epoch = session.get('epoch');
    const read = store.openCursor(range);
    let invalidated: SyncReplicaState | undefined;
    let result: SyncReplicaState | undefined;
    read.onsuccess = () => {
      const current: SyncReplicaState | undefined = read.result?.value;
      const generation = epoch.result ?? 0;
      if (
        (expectedEpoch !== undefined && expectedEpoch !== generation) ||
        (expected && (!current || !samePartition(expected, current))) ||
        (!expected && expectedEpoch === undefined && current && initial && !samePartition(initial, current))
      ) {
        tx.abort();
        return;
      }
      result = current ? change(current) : initial;
      if (!result || !current || !samePartition(current, result)) {
        invalidated = current;
        session.put(generation + 1, 'epoch');
        store.delete(range);
      }
      if (result) store.put(result);
    };
    tx.oncomplete = () => {
      resolve(result);
      if (invalidated) {
        const channel = partitionChannel(db);
        const { tenantId, policyFingerprint } = invalidated;
        channel?.postMessage({ tenantId, policyFingerprint });
        channel?.close();
      }
    };
    tx.onabort = () => reject(tx.error ?? new PartitionChanged('Session changed.'));
  });
}
