import type { CoOpenAffinity } from '@activity-logger/core/layout';

// This disposable journal stores unordered ID pairs only, never note projections.
export async function coOpenHistory(pair?: readonly [string, string], name = 'canvas-demo-affinity') {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pairs', { keyPath: ['from', 'to'] });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<CoOpenAffinity[]>((resolve, reject) => {
      const tx = db.transaction('pairs', pair ? 'readwrite' : 'readonly');
      const store = tx.objectStore('pairs');
      let rows: CoOpenAffinity[];
      function read() {
        const all = store.getAll();
        all.onsuccess = () => { rows = all.result; };
      }
      if (pair && pair[0] !== pair[1]) {
        const [from, to] = [...pair].sort();
        const request = store.get([from, to]);
        request.onsuccess = () => {
          store.put({ from, to, count: (request.result?.count ?? 0) + 1 });
          read();
        };
      } else read();
      tx.oncomplete = () => resolve(rows);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
