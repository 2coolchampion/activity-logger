import type { OfflineIndex } from './offline-search';
import type { Phase2Item } from '@activity-logger/core';
import type { CoOpenAffinity } from '@activity-logger/core/layout';
import { openReplica, PartitionChanged } from '../sync/replica-db';

export interface LibrarySnapshot {
  session: string;
  expires: number;
  refreshing?: boolean;
  offline?: { partition: string; generation: string; index?: OfflineIndex };
  items: Phase2Item[];
  history: CoOpenAffinity[];
}

// Use the graph replica's transaction boundary. A stale tab can neither
// repopulate a signed-out partition nor append a pair for a retired source.
export async function libraryTransaction(
  db: IDBDatabase, change?: (previous: LibrarySnapshot | undefined) => LibrarySnapshot | undefined,
  expectedEpoch?: number,
) {
  return new Promise<LibrarySnapshot | undefined>((resolve, reject) => {
    const tx = db.transaction('session', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('session');
    const epoch = store.get('libraryEpoch');
    const read = store.get('library');
    let result: LibrarySnapshot | undefined;
    read.onsuccess = () => {
      if (expectedEpoch !== undefined && (epoch.result ?? 0) !== expectedEpoch) return tx.abort();
      result = read.result;
      if (!change) return;
      result = change(result);
      if (result) store.put(result, 'library');
      else if (expectedEpoch === undefined || read.result) {
        store.delete('library');
        store.put((epoch.result ?? 0) + 1, 'libraryEpoch');
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new PartitionChanged());
  });
}

export function libraryEpoch(db: IDBDatabase) {
  return new Promise<number>((resolve, reject) => {
    const read = db.transaction('session').objectStore('session').get('libraryEpoch');
    read.onsuccess = () => resolve(read.result ?? 0);
    read.onerror = () => reject(read.error);
  });
}

export async function clearLibrary() {
  const db = await openReplica();
  try {
    await libraryTransaction(db, () => undefined);
    const channel = new BroadcastChannel('canvas-library');
    channel.postMessage('clear');
    channel.close();
  } finally { db.close(); }
}

export function replaceLibrary(previous: LibrarySnapshot | undefined, session: string, expires: number, items: Phase2Item[]) {
  const ids = new Set(items.map(item => item.entity_id));
  const history = previous?.session === session
    ? previous.history.filter(pair => ids.has(pair.from) && ids.has(pair.to)) : [];
  return { session, expires, items, history };
}

export async function recordPair(db: IDBDatabase, session: string, a: string, b: string) {
  const [from, to] = [a, b].sort();
  const snapshot = await libraryTransaction(db, current => {
    if (!current || current.session !== session || current.expires <= Date.now() || from === to ||
      ![from, to].every(id => current.items.some(item => item.entity_id === id))) return current;
    const pair = current.history.find(row => row.from === from && row.to === to);
    if (pair) pair.count++;
    else current.history.push({ from, to, count: 1 });
    return current;
  });
  return snapshot?.session === session ? snapshot.history : [];
}

// The index lives inside the session snapshot so logout, account replacement
// and invalidation are atomic with removing its source data.
export function attachIndex(db: IDBDatabase, index: OfflineIndex) {
  return libraryTransaction(db, old => {
    if (old?.offline?.generation === index.generation && old.offline.partition === index.partition &&
        !old.refreshing && old.expires > Date.now()) old.offline.index = index;
    return old;
  });
}

export async function discardIndex(database?: IDBDatabase, generation?: string) {
  const db = database ?? await openReplica();
  try {
    await libraryTransaction(db, old => {
      if (old?.offline && (!generation || old.offline.generation === generation)) delete old.offline;
      return old;
    });
    if (!generation) {
      const channel = new BroadcastChannel('canvas-library');
      channel.postMessage('discard-index');
      channel.close();
    }
  } finally { if (!database) db.close(); }
}
