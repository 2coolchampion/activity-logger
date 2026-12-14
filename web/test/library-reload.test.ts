import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { connect } from '../src/library/LibraryGate';
import { libraryTransaction, replaceLibrary } from '../src/library/cache';
import { openReplica } from '../src/sync/replica-db';

it('keeps offline authorization when navigation aborts the outgoing page’s IndexedDB read', async () => {
  const db = await openReplica(crypto.randomUUID());
  const expires = Date.now() + 60000;
  const session = JSON.stringify(['owner', expires]);
  const snapshot = replaceLibrary(undefined, session, expires, [{
    entity_id: crypto.randomUUID(), revision: 1, kind: 'voice', text: 'River', source_ids: [], status: 'ready',
  }]);
  await libraryTransaction(db, () => snapshot);
  const tab = new Map([['canvas-library-session', session]]);
  const browser = new EventTarget();
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('navigator', { onLine: false });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('sessionStorage', { getItem: tab.get.bind(tab), removeItem: tab.delete.bind(tab) });
  vi.stubGlobal('location', { origin: 'https://local.invalid' });
  const transaction = db.transaction.bind(db);
  let read!: IDBTransaction;
  vi.spyOn(db, 'transaction').mockImplementationOnce((...args) => read = transaction(...args));
  const notice = vi.fn();
  const outgoing = connect(db, vi.fn(), notice);
  try {
    browser.dispatchEvent(new Event('pagehide'));
    const aborted = new Promise(resolve => read.addEventListener('abort', resolve));
    read.abort();
    await aborted;
    const publish = vi.fn();
    const incoming = connect(await openReplica(db.name), publish, notice);
    try {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith({
        ...snapshot, online: false, actions: [], refreshing: false,
      }));
    } finally {
      incoming.stop();
    }
    expect(notice).not.toHaveBeenCalled();
    expect(tab.get('canvas-library-session')).toBe(session);
  } finally {
    outgoing.stop();
    vi.unstubAllGlobals();
  }
});
