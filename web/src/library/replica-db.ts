import { type SyncReplicaState } from '@activity-logger/core/sync';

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

export class PartitionChanged extends Error {}

export function partitionChannel(db?: IDBDatabase) {
  return typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel((db?.name ?? 'activity-graph') + ':partition');
}

// Advance the epoch so a late bootstrap cannot undo logout.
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

function textQueueKeys(storage: Pick<Storage, 'removeItem'>) {
  // Existing editor keys are tenant:ISO-expiry:entity:view. On a reload
  // session restore can fail before React knows the previous session.
  return Object.keys(storage).filter(key => /^[^:]+:.+:[^:]+:(primary|secondary)$/.test(key));
}

export function clearTextQueues(storage: Pick<Storage, 'removeItem'>) {
  for (const key of textQueueKeys(storage)) storage.removeItem(key);
  storage.removeItem('text-selection');
}
