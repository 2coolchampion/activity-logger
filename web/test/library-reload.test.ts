import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { connect } from '../src/library/LibraryGate';
import { clearLibrary, libraryTransaction, replaceLibrary } from '../src/library/cache';
import { openReplica } from '../src/library/replica-db';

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

it('requires discovery and consent, restores only the authorized generation, then clears it on disablement', async () => {
  const db = await openReplica(crypto.randomUUID());
  const tab = new Map<string, string>();
  const browser = new EventTarget();
  const network = { onLine: true };
  const session = { authenticated: true, tenant_id: 'owner', allow_secret: false,
    expires_at: new Date(Date.now() + 60000).toISOString() };
  const item = { entity_id: crypto.randomUUID(), revision: 1, kind: 'text', text: 'River', source_ids: [], status: 'ready' };
  let enabled = false;
  const request = vi.fn(async (url: string) => {
    if (url.endsWith('/session')) return Response.json(session);
    if (url.endsWith('/actions')) return Response.json({
      actions: enabled ? [{ name: 'read_skill' }, { name: 'source_list' }] : [{ name: 'source_list' }],
    });
    return Response.json({ items: [item], next: null });
  });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('navigator', network);
  vi.stubGlobal('WebSocket', class { close() {} });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('sessionStorage', { getItem: tab.get.bind(tab), setItem: tab.set.bind(tab), removeItem: tab.delete.bind(tab) });
  vi.stubGlobal('location', new URL('https://local.invalid'));
  vi.stubGlobal('fetch', request);
  const shown = vi.fn<Parameters<typeof connect>[1]>();
  const last = () => shown.mock.calls.at(-1)?.[0];
  const handle = connect(db, shown, vi.fn());
  try {
    await vi.waitFor(() => expect(last()?.online).toBe(true));
    expect(last()?.searchPartition).toBeUndefined();
    handle.setOfflineSearch(true);
    expect((await libraryTransaction(db))?.offline).toBeUndefined();
    enabled = true;
    await handle.refresh();
    expect(last()?.searchPartition).toBeTruthy();
    expect(last()?.offline).toBeUndefined();
    handle.setOfflineSearch(true);
    await vi.waitFor(() => expect(last()?.offline?.index).toBeDefined());
    const generation = last()?.offline?.generation;
    request.mockClear();
    network.onLine = false;
    await handle.refresh();
    expect(last()?.online).toBe(false);
    expect(last()?.offline?.index?.generation).toBe(generation);
    expect(request).not.toHaveBeenCalled();
    network.onLine = true;
    enabled = false;
    const reconnect = handle.refresh();
    expect(last()?.items).toEqual([]);
    expect(last()?.offline).toBeUndefined();
    await reconnect;
    expect(last()?.online).toBe(true);
    expect((await libraryTransaction(db))?.offline).toBeUndefined();
  } finally {
    handle.stop();
    vi.unstubAllGlobals();
  }
});

it.each(['clearLibrary', 'refresh 401', 'client 401', 'session expiry', 'logout'])(
  'purges legacy graph replicas and the library on %s', async scenario => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const db = await openReplica();
    const expires = Date.now() + 60000;
    const session = JSON.stringify(['owner', expires]);
    const countReplicas = () => new Promise<number>((resolve, reject) => {
      const request = db.transaction('replicas').objectStore('replicas').count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.transaction('replicas', 'readwrite').objectStore('replicas').put({
      tenantId: 'owner', policyFingerprint: 'legacy', snapshot: { textStreams: ['private'] },
    });
    await libraryTransaction(db, () => replaceLibrary(undefined, session, expires, []));
    expect(await countReplicas()).toBe(1);

    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('navigator', { onLine: scenario === 'refresh 401' });
    vi.stubGlobal('location', new URL('https://local.invalid'));
    vi.stubGlobal('sessionStorage', { getItem: () => session, removeItem() {} });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
    vi.stubGlobal('fetch', async () => Response.json({}, { status: scenario === 'logout' ? 200 : 401 }));
    const shown = vi.fn();
    const notice = vi.fn();
    let handle: ReturnType<typeof connect> | undefined;
    try {
      if (scenario === 'clearLibrary') await clearLibrary();
      else {
        handle = connect(await openReplica(), shown, notice);
        if (scenario !== 'refresh 401') await vi.waitFor(() => expect(shown).toHaveBeenCalled());
        if (scenario === 'session expiry') {
          vi.spyOn(Date, 'now').mockReturnValue(expires);
          document.dispatchEvent(new Event('visibilitychange'));
        } else if (scenario === 'client 401') {
          await expect(handle.client.session()).rejects.toMatchObject({ status: 401 });
        } else if (scenario === 'logout') {
          await handle.logout();
          expect(notice).toHaveBeenCalledWith('Signed out.');
        }
      }
      await vi.waitFor(async () => expect(await libraryTransaction(db)).toBeUndefined());
      expect(await countReplicas()).toBe(0);
    } finally {
      handle?.stop();
      db.close();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  'refreshes workspace revisions on focus, sync and reconnect with identical sources and no read_skill',
  'defers writes during practice and exits on a revised or withdrawn lesson',
  'supersedes practice on access denial',
])('%s', async scenario => {
  // A prior denial can finish broadcasting after its simulated tab closes.
  vi.stubGlobal('BroadcastChannel', class { postMessage() {} close() {} });
  const { defaults, specs, keymap, verifier } = await import('../src/workspace/defaults');
  const db = await openReplica(crypto.randomUUID());
  const tab = new Map<string, string>();
  const browser = new EventTarget();
  const network = { onLine: true };
  let socket: { onmessage?: (event: { data: string }) => void };
  const session = { authenticated: true, tenant_id: 'owner', allow_secret: false,
    expires_at: new Date(Date.now() + 60000).toISOString() };
  const spec = { entity_id: crypto.randomUUID(), revision: 1, schema_status: 'compatible', schema_version: 1,
    active_version: 1, diagnostics: [], trait_name: verifier, data: specs[keymap],
    link_revision: null, verifier_id: null, verifier_revision: null };
  const map = { ...spec, entity_id: crypto.randomUUID(), data: defaults, trait_name: keymap,
    link_revision: 1, verifier_id: spec.entity_id, verifier_revision: 1 };
  const { lessons } = await import('../src/learn/seeds');
  const verifierRow = { ...spec, entity_id: crypto.randomUUID(), data: specs['#feature-lesson'] };
  const lesson = { ...map, trait_name: '#feature-lesson', entity_id: crypto.randomUUID(),
    verifier_id: verifierRow.entity_id, data: lessons.find(row => row.slug === 'mouseless')! };
  const records = [spec, map, verifierRow, lesson];
  let denied = false;
  const actions = ['source_list', 'workspace_list', 'workspace_validate'];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/session')) return Response.json(session);
    if (url.endsWith('/actions')) return Response.json({ actions: actions.map(name => ({ name })) });
    if (url.endsWith('/source_list')) return Response.json({ items: [], next: null });
    expect(url).toMatch(/workspace_list$/);
    if (denied) return Response.json({}, { status: 403 });
    const { kind } = JSON.parse(String(init.body));
    return Response.json({ records: records.filter(r => r.trait_name === kind), seq: map.revision, next: null });
  });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('navigator', network);
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: { data: string }) => void;
    constructor() { socket = this; }
    close() {}
  });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('sessionStorage', { getItem: tab.get.bind(tab), setItem: tab.set.bind(tab), removeItem: tab.delete.bind(tab) });
  vi.stubGlobal('location', new URL('https://local.invalid'));
  const shown = vi.fn<Parameters<typeof connect>[1]>();
  const last = () => shown.mock.calls.at(-1)?.[0];
  const revision = () => last()?.workspace?.records.find(r => r.trait_name === keymap)?.revision;
  const connection = connect(db, shown, vi.fn());
  try {
    await vi.waitFor(() => expect(revision()).toBe(1));
    if (scenario.startsWith('supersedes')) {
      const partition = last()!.workspace!.partition;
      const cancel = vi.fn();
      const exit = connection.beginPractice('mouseless', cancel);
      expect(connection.canRestore(partition)).toBe(true);
      denied = true;
      await connection.refresh();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(connection.canRestore(partition)).toBe(false);
      expect(last()).toBeUndefined();
      exit();
      return;
    }
    if (scenario.startsWith('defers')) {
      const pendingPair = connection.pair('a', 'b');
      const cancel = vi.fn();
      const finish = connection.beginPractice('mouseless', cancel);
      const storage = vi.spyOn(sessionStorage, 'setItem');
      const put = vi.spyOn(IDBObjectStore.prototype, 'put');
      await pendingPair;
      await expect(connection.saveDraft(last()!.workspace!.partition)).rejects.toThrow();
      map.revision++;
      await connection.reloadWorkspace();
      expect(storage).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(revision()).toBe(1);
      put.mockRestore();
      storage.mockRestore();
      finish();
      await vi.waitFor(() => expect(revision()).toBe(2));
      for (const change of ['revision', 'withdrawal']) {
        const end = connection.beginPractice('mouseless', () => { cancel(); end(); });
        if (change === 'revision') lesson.revision++;
        else records.pop();
        await connection.reloadWorkspace();
        expect(cancel).toHaveBeenCalledTimes(1);
        cancel.mockClear();
        expect(connection.canRestore(last()!.workspace!.partition)).toBe(true);
      }
      return;
    }
    map.revision++;
    browser.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(revision()).toBe(2));
    map.revision++;
    socket!.onmessage!({ data: 'tick' });
    await vi.waitFor(() => expect(revision()).toBe(3));
    network.onLine = false;
    await connection.refresh();
    const partition = last()!.workspace!.partition;
    await connection.saveDraft(partition, { partition, pending: true, config: defaults, base: 3, entity: map.entity_id });
    network.onLine = true;
    map.revision++;
    await connection.refresh();
    expect(revision()).toBe(4);
    expect(last()?.draft?.base).toBe(3);
    actions.pop();
    await connection.refresh();
    expect(last()?.draft).toBeUndefined();
    expect(last()?.workspace?.partition).not.toBe(partition);
    denied = true;
    await connection.refresh();
    expect(last()).toBeUndefined();
  } finally {
    connection.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
