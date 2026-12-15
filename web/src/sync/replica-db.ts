import { samePartition, type SyncReplicaState } from '@activity-logger/core/sync';

function graphOnly(state: SyncReplicaState) {
  if (!state.snapshot.textStreams) return state;
  const { textStreams, ...snapshot } = state.snapshot;
  return { ...state, snapshot };
}

export function openReplica(name = 'activity-graph') {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 3);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('replicas'))
        request.result.createObjectStore('replicas', { keyPath: ['tenantId', 'policyFingerprint'] });
      if (!request.result.objectStoreNames.contains('session')) request.result.createObjectStore('session');
      // Older graph tabs could cache fully authorized text. Purge only those
      // projections during upgrade, retaining graph drafts and conflicts.
      const read = request.transaction!.objectStore('replicas').openCursor();
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) return;
        const state: SyncReplicaState = cursor.value;
        if (state.snapshot.textStreams) cursor.update(graphOnly(state));
        cursor.continue();
      };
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

export function partitionChannel(db?: IDBDatabase) {
  return typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel((db?.name ?? 'activity-graph') + ':partition');
}

// Share the epoch with updateReplica so a late bootstrap cannot undo logout.
function invalidateLibrary(session: IDBObjectStore) {
  const epoch = session.get('libraryEpoch');
  epoch.onsuccess = () => session.put((epoch.result ?? 0) + 1, 'libraryEpoch');
  session.delete('library');
}

export async function clearAllReplicas(database?: IDBDatabase) {
  const db = database ?? (await openReplica());
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['replicas', 'session'], 'readwrite');
      const session = tx.objectStore('session');
      const epoch = session.get('epoch');
      epoch.onsuccess = () => session.put((epoch.result ?? 0) + 1, 'epoch');
      invalidateLibrary(session);
      tx.objectStore('replicas').clear();
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    const channel = partitionChannel(db);
    channel?.postMessage({ all: true });
    channel?.close();
    if (!database) db.close();
  }
}

export function textQueueKeys(storage: Pick<Storage, 'removeItem'>) {
  // Existing editor keys are tenant:ISO-expiry:entity:view. On a reload
  // session restore can fail before React knows the previous session.
  return Object.keys(storage).filter(key => /^[^:]+:.+:[^:]+:(primary|secondary)$/.test(key));
}

export function clearTextQueues(storage: Pick<Storage, 'removeItem'>) {
  for (const key of textQueueKeys(storage)) storage.removeItem(key);
  storage.removeItem('text-selection');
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
        if (current) {
          // A suspended Canvas can miss the partition broadcast. Fence the
          // library in this transaction before any offline reload can use it.
          const library = session.get('library');
          library.onsuccess = () => {
            if (!library.result) return;
            try {
              if (JSON.parse(library.result.session)[0] !== tenant) return;
            } catch { /* Discard a malformed partition. */ }
            invalidateLibrary(session);
          };
        }
        session.put(generation + 1, 'epoch');
        store.delete(range);
      }
      // The graph view has no text editor. Never persist privileged Loro
      // projections in its offline snapshot, including on incremental pulls.
      if (result) {
        result = graphOnly(result);
        store.put(result);
      }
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
