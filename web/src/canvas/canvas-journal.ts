import type { CanvasPrivacy } from './privacy';
import { HybridStore, type HybridSnapshot } from './hybrid-store';
import { sampleJournal } from './journal';

const database = 'canvas-demo-hybrid-v1';

// One read/write transaction compares and replaces the entire demo journal.
// Even if a notification is delayed, a stale tab cannot overwrite a retirement.
export function exchange(db: IDBDatabase, expected?: string, next?: HybridSnapshot) {
  return new Promise<HybridSnapshot | undefined>((resolve, reject) => {
    const tx = db.transaction('journal', next ? 'readwrite' : 'readonly');
    const table = tx.objectStore('journal');
    const request = table.get('current');
    let current: HybridSnapshot | undefined;
    request.onsuccess = () => {
      current = request.result;
      if (next && current?.snapshotId === expected) {
        table.put(next, 'current');
        current = next;
      }
    };
    tx.oncomplete = () => resolve(current);
    tx.onabort = () => reject(tx.error);
  });
}

export function openJournal(name = database) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('journal');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function connectJournal(privacy: CanvasPrivacy, redraw: () => void,
  remote: () => void, warn: (message: string) => void) {
  const db = await openJournal();
  const channel = new BroadcastChannel(database);
  let head: string | undefined;
  let closed = false;
  const store = new HybridStore(sampleJournal(Date.now()), privacy, save);
  function failed() {
    warn('Canvas storage failed. Changes may be unsaved. Reopen before continuing.');
  }
  function load(record: HybridSnapshot) {
    head = record.snapshotId;
    store.restore(record);
    remote();
  }
  function save() {
    const expected = head;
    const next = store.snapshot();
    head = next.snapshotId;
    redraw();
    void exchange(db, expected, next).then(record => {
      if (record?.snapshotId === next.snapshotId) {
        if (!closed) channel.postMessage(next.snapshotId);
        return;
      }
      if (record && head === next.snapshotId) {
        load(record);
        warn('Another tab saved first. Its changes were loaded. Review and retry your edit.');
      }
    }).catch(failed);
  }
  async function refresh() {
    const expected = head;
    const record = await exchange(db);
    if (!closed && expected === head && record && record.snapshotId !== head) load(record);
  }
  // Stage deletion separately so the UI only drops content after durable commit.
  async function retire(...args: Parameters<HybridStore['commitContainerRetirement']>) {
    if (store.masked) return 'unavailable';
    const staged = new HybridStore([], { streamer: false, narrow: false });
    staged.restore(store.snapshot());
    const status = staged.commitContainerRetirement(...args);
    if (status !== 'retired') return status;
    const next = staged.snapshot();
    try {
      const record = await exchange(db, head, next);
      if (!record) return 'unavailable';
      load(record);
      if (record.snapshotId !== next.snapshotId) return 'stale_impact';
      if (!closed) channel.postMessage(next.snapshotId);
      return 'retired';
    } catch {
      failed();
      return 'unavailable';
    }
  }
  channel.onmessage = () => { void refresh().catch(failed); };
  await refresh();
  return {
    store, retire,
    close() { closed = true; channel.close(); db.close(); },
  };
}

export type CanvasJournal = Awaited<ReturnType<typeof connectJournal>>;
