import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { connect } from '../src/library/LibraryGate';
import { libraryTransaction, replaceLibrary } from '../src/library/cache';
import { openReplica } from '../src/sync/replica-db';

it.each([
  'abort before pagehide', 'abort after pagehide', 'online during unload', 'normal reconnect',
  'canceled navigation', 'interaction after cancellation', 'expiry during unload', 'back-forward cache restore',
])('offline library access — %s', async scenario => {
  const db = await openReplica(crypto.randomUUID());
  const expires = Date.now() + 60000;
  const session = JSON.stringify(['owner', expires]);
  const snapshot = replaceLibrary(undefined, session, expires, [{
    entity_id: crypto.randomUUID(), revision: 1, kind: 'voice', text: 'River', source_ids: [], status: 'ready',
  }]);
  await libraryTransaction(db, () => snapshot);
  const tab = new Map([['canvas-library-session', session]]);
  const browser = Object.assign(new EventTarget(), { navigation: new EventTarget() });
  vi.stubGlobal('window', browser);
  // Expiry broadcasts a clear asynchronously. Keep each simulated tab group isolated.
  vi.stubGlobal('BroadcastChannel', class { postMessage() {} close() {} });
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('navigator', { onLine: false });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('sessionStorage', { getItem: tab.get.bind(tab), removeItem: tab.delete.bind(tab) });
  vi.stubGlobal('location', { origin: 'https://local.invalid' });
  const transaction = db.transaction.bind(db);
  let read!: IDBTransaction;
  vi.spyOn(db, 'transaction').mockImplementationOnce((...args) => read = transaction(...args));
  const notice = vi.fn();
  const shown = vi.fn();
  const outgoing = connect(db, shown, notice);
  try {
    if (!scenario.startsWith('abort')) {
      await vi.waitFor(() => expect(shown).toHaveBeenCalled());
      if (scenario !== 'normal reconnect') browser.dispatchEvent(new Event('beforeunload'));
      vi.stubGlobal('navigator', { onLine: true });
      browser.dispatchEvent(new Event('online'));
      expect(shown).toHaveBeenLastCalledWith(expect.objectContaining({ items: [], history: [], refreshing: true }));
      if (scenario === 'normal reconnect') {
        expect(tab.has('canvas-library-session')).toBe(false);
        return;
      }
      if (scenario === 'expiry during unload') {
        vi.spyOn(Date, 'now').mockReturnValue(expires);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(tab.has('canvas-library-session')).toBe(false);
        expect(notice).toHaveBeenCalledWith('Session expired. Sign in again.');
        return;
      }
      if (scenario !== 'online during unload') {
        vi.stubGlobal('navigator', { onLine: false });
        browser.dispatchEvent(new Event('offline'));
        if (scenario === 'canceled navigation') browser.navigation.dispatchEvent(new Event('navigateerror'));
        else if (scenario === 'interaction after cancellation') browser.dispatchEvent(new Event('pointerdown'));
        else {
          browser.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
          browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        }
        await vi.waitFor(() => expect(notice).toHaveBeenCalledWith('Connect to sign in.'));
        expect(tab.has('canvas-library-session')).toBe(false);
        return;
      }
      // Chrome ran a timer while still reporting online, then silently
      // returned to offline before pagehide.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(tab.get('canvas-library-session')).toBe(session);
      vi.stubGlobal('navigator', { onLine: false });
      browser.dispatchEvent(new Event('pagehide'));
    } else {
      browser.dispatchEvent(new Event('beforeunload'));
      if (scenario === 'abort after pagehide') browser.dispatchEvent(new Event('pagehide'));
      const aborted = new Promise(resolve => read.addEventListener('abort', resolve));
      read.abort();
      await aborted;
      // Allow the rejected read to reach the outgoing connection before pagehide.
      await new Promise(resolve => setImmediate(resolve));
      if (scenario === 'abort before pagehide') browser.dispatchEvent(new Event('pagehide'));
    }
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
