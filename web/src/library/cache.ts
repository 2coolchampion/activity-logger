import { validDraft, validateDocuments, workspacePartition, type Draft, type Workspace } from '../workspace/documents';
import type { OfflineIndex } from './offline-search';
import type { LibraryItem } from '@activity-logger/core';
import type { CoOpenAffinity } from '@activity-logger/core/layout';
import { clearAllReplicas, openReplica, PartitionChanged } from './replica-db';

export interface LibrarySnapshot {
  session: string;
  expires: number;
  refreshing?: boolean;
  workspace?: Workspace;
  draft?: Draft;
  offline?: { partition: string; generation: string; index?: OfflineIndex };
  items: LibraryItem[];
  history: CoOpenAffinity[];
}

// Use the graph replica's transaction boundary. A stale tab can neither
// repopulate a signed-out partition nor append a pair for a retired source.
export async function libraryTransaction(
  db: IDBDatabase, change?: (previous: LibrarySnapshot | undefined) => LibrarySnapshot | undefined,
  expectedEpoch?: number, advanceEpoch = false, signal?: AbortSignal,
) {
  return new Promise<LibrarySnapshot | undefined>((resolve, reject) => {
    const tx = db.transaction('session', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('session');
    const epoch = store.get('libraryEpoch');
    const read = store.get('library');
    let result: LibrarySnapshot | undefined;
    read.onsuccess = () => {
      if (expectedEpoch !== undefined && (epoch.result ?? 0) !== expectedEpoch) return tx.abort();
      // Practice can start while this transaction waits behind another writer.
      // Check again in the task that actually issues put/delete.
      if (signal?.aborted) return;
      result = read.result;
      if (!change) return;
      try { result = change(result); } catch { return tx.abort(); }
      if (advanceEpoch) store.put((epoch.result ?? 0) + 1, 'libraryEpoch');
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
  await clearAllReplicas();
  const channel = new BroadcastChannel('canvas-library');
  channel.postMessage('clear');
  channel.close();
}

export function replaceLibrary(previous: LibrarySnapshot | undefined, session: string, expires: number, items: LibraryItem[],
  workspace?: Workspace): LibrarySnapshot {
  const ids = new Set(items.map(item => item.entity_id));
  const history = previous?.session === session
    ? previous.history.filter(pair => ids.has(pair.from) && ids.has(pair.to)) : [];
  const draft = previous?.session === session && previous.expires === expires &&
    previous.workspace?.partition === workspace?.partition ? validDraft(previous.draft, workspace) : undefined;
  return { session, expires, items, history, workspace, draft };
}

export function restoreWorkspace(snapshot: LibrarySnapshot) {
  const saved = snapshot.workspace;
  if (!saved) return {};
  try {
    const [session, actions] = JSON.parse(saved.partition);
    if (session !== snapshot.session || !actions.includes('source_list') ||
        workspacePartition(session, actions) !== saved.partition) return {};
    const workspace = validateDocuments(saved.partition, saved.records);
    if (saved.status !== 'ready' && saved.status !== 'empty') {
      workspace.status = saved.status;
      workspace.records = [];
    }
    if (actions.includes('workspace_list') && (workspace.status === 'ready' || workspace.status === 'empty') && workspace.status === saved.status) {
      // projectGoal parses edges again and joins only to the restored authorized titles.
      if (Array.isArray(saved.goalEdges)) workspace.goalEdges = saved.goalEdges;
      if (actions.includes('workspace_choices') && Array.isArray(saved.choices))
        workspace.choices = saved.choices.filter(row => row && typeof row.entity_id === 'string' &&
          typeof row.title === 'string' && row.title.length <= 240 && ['text', 'code', 'entity'].includes(row.kind));
    }
    return { workspace, draft: validDraft(snapshot.draft, workspace),
      // Local drafts may remain editable offline. Never restore live actions.
      canDraftText: actions.includes('import_text') };
  } catch { return {}; }
}

export function writeDraft(db: IDBDatabase, epoch: number, session: string, partition: string, draft?: Draft, signal?: AbortSignal) {
  return libraryTransaction(db, old => {
    if (!old || old.session !== session || old.expires <= Date.now() || old.refreshing ||
        old.workspace?.partition !== partition || (draft && !validDraft(draft, old.workspace)))
      throw new PartitionChanged();
    return { ...old, draft };
  }, epoch, false, signal);
}

export function purgeWorkspace(db: IDBDatabase) {
  return libraryTransaction(db, old => old &&
    { ...old, workspace: undefined, draft: undefined, offline: undefined }, undefined, true);
}

export async function recordPair(db: IDBDatabase, session: string, a: string, b: string, signal?: AbortSignal) {
  const [from, to] = [a, b].sort();
  const snapshot = await libraryTransaction(db, current => {
    if (!current || current.session !== session || current.expires <= Date.now() || from === to ||
      ![from, to].every(id => current.items.some(item => item.entity_id === id))) return current;
    const pair = current.history.find(row => row.from === from && row.to === to);
    if (pair) pair.count++;
    else current.history.push({ from, to, count: 1 });
    return current;
  }, undefined, false, signal);
  return snapshot?.session === session ? snapshot.history : [];
}

// The index lives inside the session snapshot so logout, account replacement
// and invalidation are atomic with removing its source data.
export function attachIndex(db: IDBDatabase, index: OfflineIndex, signal?: AbortSignal) {
  return libraryTransaction(db, old => {
    if (old?.offline?.generation === index.generation && old.offline.partition === index.partition &&
        !old.refreshing && old.expires > Date.now()) old.offline.index = index;
    return old;
  }, undefined, false, signal);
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
