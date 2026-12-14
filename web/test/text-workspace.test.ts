import 'fake-indexeddb/auto';
import { emptyReplica, enqueue } from '@activity-logger/core/sync';
import { loadReplica, openReplica, updateReplica } from '../src/sync/replica-db';
import { endTextAccess, enforceExpiry, expiryKey, rememberSelection, streamerMode } from '../src/text-access';
import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { TextOutbox } from '../src/text-outbox';
import { act, createElement } from 'react';
import { loroEngine } from '@activity-logger/text-stream';
import { bindStream } from '../src/prosemirror-text-stream';
import { socketBrowser } from './socket-browser';

vi.mock('../src/prosemirror-text-stream', () => ({ bindStream: vi.fn() }));

test('reconnect waits for a snapshot and duplicate acknowledgements cannot drop the next edit', async () => {
  const queue: number[][] = [];
  const sent: number[][] = [];
  const send = (bytes: Uint8Array) => sent.push([...bytes]);
  const outbox = new TextOutbox(queue, send);
  const ack = (bytes: number[]) => 'ws:' + createHash('sha256').update(bytes.join(',')).digest('hex');
  const a = [1, 2], b = [3];
  outbox.disconnect();
  queue.push(a);
  await outbox.send();
  expect(sent).toEqual([]);
  await outbox.connected();
  queue.push(b);
  await outbox.send();
  expect(sent).toEqual([a]);
  outbox.disconnect();
  expect(outbox.acknowledge(ack(a))).toBe(false);
  await outbox.connected();
  expect(sent).toEqual([a, a]);
  expect(outbox.acknowledge(ack(a))).toBe(true);
  const sending = outbox.send();
  expect(outbox.acknowledge(ack(a))).toBe(false);
  await sending;
  expect(outbox.acknowledge(ack(a))).toBe(false);
  expect(queue).toEqual([b]);
  expect(sent).toEqual([a, a, b]);
  expect(outbox.acknowledge(ack(b))).toBe(true);
  expect(queue).toEqual([]);
});

const key = 'tenant:expiry:entity:primary';
function storage() {
  return {
    [key]: '[[123]]',
    'text-selection': 'secret',
    'activity-graph-session': 'graph',
    removeItem(name: string) { Reflect.deleteProperty(this, name); },
  };
}

test('text denial preserves graph drafts and logout clears both stores', async () => {
  const db = await openReplica(crypto.randomUUID());
  try {
    const draft = enqueue(emptyReplica('t', 'p'), {
      action: 'trait_put', operationId: 'pending', baseRevision: 1, input: { data: 'draft' },
    });
    await updateReplica(db, undefined, () => draft);
    const tab = storage();
    await endTextAccess(tab, 'denied', db);
    expect(tab[key]).toBeUndefined();
    expect(tab['activity-graph-session']).toBe('graph');
    expect(await loadReplica(db, 't', 'p')).toEqual(draft);
    const logout = storage();
    await endTextAccess(logout, 'logout', db);
    expect(logout[key]).toBeUndefined();
    expect(logout['activity-graph-session']).toBeUndefined();
    expect(await loadReplica(db, 't', 'p')).toBeUndefined();
  } finally { db.close(); }
});

test.each(['timeout', 'visibilitychange', 'focus', 'online'])('offline expiry clears privileged state on %s', event => {
  vi.useFakeTimers();
  const tab = storage();
  const events = new EventTarget();
  const expire = vi.fn(() => endTextAccess(tab, 'denied'));
  const stop = enforceExpiry(Date.now() + 500, expire, events, events);
  try {
    vi.advanceTimersByTime(499);
    expect(expire).not.toHaveBeenCalled();
    if (event === 'timeout') vi.advanceTimersByTime(1);
    else {
      vi.setSystemTime(Date.now() + 1000);
      events.dispatchEvent(new Event(event));
    }
    expect(expire).toHaveBeenCalledOnce();
    expect(tab[key]).toBeUndefined();
    expect(tab['text-selection']).toBeUndefined();
  } finally { stop(); vi.useRealTimers(); }
});

test('Streamer Mode waits for pending edits and purges privileged state on entry and masked reload', () => {
  const tab = storage();
  expect(streamerMode(tab, 'enable')).toBe(false);
  expect(tab[key]).toBe('[[123]]');
  tab.removeItem(key);
  expect(streamerMode(tab, 'enable')).toBe(true);
  expect(tab['text-selection']).toBeUndefined();
  const reload = storage();
  expect(streamerMode(reload, 'reload')).toBe(true);
  expect(reload[key]).toBeUndefined();
  expect(reload['text-selection']).toBeUndefined();
});

test('only a public selection survives Streamer Mode and a subsequent unmasked reload', () => {
  const tab = {
    [expiryKey]: String(Date.now() + 60000),
    getItem(name: string) { return Reflect.get(this, name) ?? null; },
    setItem(name: string, value: string) { Reflect.set(this, name, value); },
    removeItem(name: string) { Reflect.deleteProperty(this, name); },
  };
  const entity = { entity_id: 'public', is_secret: false };
  rememberSelection(tab, entity, false);
  expect(tab.getItem('text-selection')).toBe('public');
  expect(streamerMode(tab, 'enable')).toBe(true);
  expect(rememberSelection(tab, entity, true)).toBe('public');
  expect(tab.getItem('text-selection')).toBeNull();

  rememberSelection(tab, entity, false);
  expect(tab.getItem('text-selection')).toBe('public');
  expect(rememberSelection(tab, { entity_id: 'secret', is_secret: true }, false)).toBe('');
  expect(tab.getItem('text-selection')).toBeNull();

  tab.setItem(expiryKey, String(Date.now() - 1));
  rememberSelection(tab, entity, false);
  expect(tab.getItem('text-selection')).toBeNull();
});

const entityId = 'f5777228-1b50-482f-8f48-7e8e8f747e2a';
const projection = (id = entityId) => Response.json({ snapshot: { entities: [{ entity_id: id }] } });

async function workspace(online = true, load = async () => projection()) {
  const browser = socketBrowser();
  browser.network.onLine = online;
  const expires_at = new Date(Date.now() + 60000).toISOString();
  vi.stubGlobal('sessionStorage', {
    'text-selection': entityId,
    getItem(name: string) { return Reflect.get(this, name) ?? null; },
    setItem(name: string, value: string) { Reflect.set(this, name, value); },
    removeItem(name: string) { Reflect.deleteProperty(this, name); },
  });
  const read = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/session')) return Response.json({ tenant_id: 't', expires_at, allow_secret: true });
    if (url.endsWith('/v2/actions/text_read')) return read();
    if (url.startsWith('/v2/sync?')) return load();
    return new Response(null, { status: 503 });
  });
  const { default: TextWorkspace } = await import('../src/TextWorkspace');
  await browser.mount(createElement(TextWorkspace));
  return { ...browser, read, queueKey: `t:${expires_at}:${entityId}:primary` };
}

test('text waits for online when the editors mount offline', async () => {
  const page = await workspace(false);
  expect(page.sockets).toHaveLength(0);
  page.network.onLine = true;
  await page.event('online');
  expect(page.sockets).toHaveLength(2);
});

test('offline cancels an armed text reconnect', async () => {
  const page = await workspace();
  const baseline = vi.getTimerCount();
  act(() => page.sockets[0].finish());
  expect(vi.getTimerCount()).toBe(baseline + 1);
  page.event('offline');
  expect(vi.getTimerCount()).toBe(baseline);
});

test('text close while navigator reports offline does not arm a retry', async () => {
  const page = await workspace();
  const baseline = vi.getTimerCount();
  page.network.onLine = false;
  act(() => page.sockets[0].finish());
  expect(vi.getTimerCount()).toBe(baseline);
});

test('text latches offline before navigator changes and reconnects once on online', async () => {
  const page = await workspace();
  page.event('offline');
  for (const socket of page.sockets) expect(socket.close).toHaveBeenCalledOnce();
  act(() => page.sockets.forEach(socket => socket.finish()));
  page.advance(3000);
  expect(page.sockets).toHaveLength(2);
  await page.event('online');
  await page.event('online');
  expect(page.sockets).toHaveLength(4);
});

test('late text callbacks cannot change a replacement revision, retry or revoke', async () => {
  const page = await workspace();
  const old = page.sockets[0];
  act(() => old.finish());
  page.advance(1000);
  const replacement = page.sockets[2];
  const revision = (n: number) => ({ data: JSON.stringify({ revision: n }) });
  await act(async () => replacement.onmessage!(revision(7)));
  expect(page.text()).toContain('Revision 7');
  await act(async () => {
    page.network.onLine = false;
    old.onopen?.();
    page.network.onLine = true;
    old.onmessage!(revision(3));
  });
  expect.soft(page.text()).toContain('Revision 7');
  act(() => old.finish());
  page.advance(1000);
  expect.soft(page.sockets).toHaveLength(3);
  act(() => old.finish(1008));
  expect(page.text()).toContain('Revision 7');
  expect(replacement.close).not.toHaveBeenCalled();
});

test('a delayed text projection cannot replace a newer online result', async () => {
  const first = Promise.withResolvers<Response>();
  const load = vi.fn(async () => projection()).mockReturnValueOnce(first.promise);
  const page = await workspace(true, load);
  await page.event('online');
  expect(page.text()).toContain(entityId);
  await act(async () => first.resolve(projection('obsolete')));
  expect(page.text()).toContain(entityId);
  expect(page.text()).not.toContain('obsolete');
});

test('offline while the journal loads also blocks newly mounted editors', async () => {
  const first = Promise.withResolvers<Response>();
  const page = await workspace(true, () => first.promise);
  page.event('offline');
  await act(async () => first.resolve(projection()));
  expect(page.sockets).toHaveLength(0);
});

test('a reconnect cannot run past the session deadline in a suspended tab', async () => {
  const page = await workspace();
  act(() => page.sockets[0].finish());
  vi.setSystemTime(Date.now() + 61000);
  page.advance(1000);
  expect(page.sockets).toHaveLength(2);
});

test.each([1009, 4009])('online does not resume a text view paused by %i', async code => {
  const page = await workspace();
  act(() => page.sockets[0].finish(code));
  await page.event('online');
  expect(page.sockets).toHaveLength(2);
  expect(page.text()).toContain('Sync paused');
});

function privateSnapshot() {
  const doc = loroEngine.create();
  doc.replace(0, 0, 'private text');
  const snapshot = doc.exportSnapshot();
  doc.dispose();
  vi.mocked(bindStream).mockImplementation((host, stream) => {
    host.textContent = stream.text;
    return {
      undo: () => false, redo: () => false, focus: vi.fn(), promote: vi.fn(),
      setWidgets: vi.fn(), receive: vi.fn(), destroy: () => stream.dispose(),
    };
  });
  return { data: snapshot };
}

test.each([401, 403])('active text_read HTTP %i removes private text and closes both sockets', async status => {
  const page = await workspace();
  const socket = page.sockets[0];
  const frame = privateSnapshot();
  act(() => socket.onmessage!(frame));
  expect(page.text()).toContain('private text');
  page.read.mockResolvedValueOnce(new Response(null, { status }));
  await act(async () => socket.onmessage!({ data: JSON.stringify({ revision: 1 }) }));
  expect(page.read).toHaveBeenCalledOnce();
  expect(page.text()).not.toContain('private text');
  expect(sessionStorage.getItem(expiryKey)).toBeNull();
  for (const ws of page.sockets) expect(ws.close).toHaveBeenCalledOnce();
  act(() => socket.onmessage!(frame));
  expect(page.text()).not.toContain('Primary View');
});

test.each([4009, 1009])('a sync 503 and retry keep the %i queue paused and unsent', async code => {
  const load = vi.fn(async () => projection());
  const page = await workspace(true, load);
  const primary = page.sockets[0];
  const frame = privateSnapshot();
  act(() => primary.onmessage!(frame));
  const [, stream, edit] = vi.mocked(bindStream).mock.calls.at(-1)!;
  const version = stream.version();
  stream.replace(0, 0, 'pending');
  const update = stream.exportUpdate(version);
  const sent = Promise.withResolvers<void>();
  primary.send.mockImplementationOnce(() => sent.resolve());
  act(() => edit(update));
  await sent.promise;
  const queued = JSON.stringify([[...update]]);
  expect(sessionStorage.getItem(page.queueKey)).toBe(queued);
  act(() => primary.finish(code));
  load.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await page.event('online');
  expect(page.text()).toContain('Projection unavailable');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(load).toHaveBeenCalledTimes(3);
  expect(page.text()).not.toContain('Projection unavailable');
  expect(page.text()).toContain('Sync paused');
  expect(page.text()).toContain('Paused · 1 pending');
  const connected = page.sockets.filter(ws => ws.readyState === WebSocket.OPEN);
  expect(connected).toHaveLength(1);
  const [secondary] = connected;
  act(() => secondary.onmessage!(frame));
  expect(secondary.send).not.toHaveBeenCalled();
  expect(primary.send).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(page.queueKey)).toBe(queued);
  act(() => secondary.finish(1008));
  expect(sessionStorage.getItem(page.queueKey)).toBeNull();
  expect(sessionStorage.getItem('paused:' + page.queueKey)).toBeNull();
});

test('a superseded text_read denial cannot revoke a newer revision', async () => {
  const page = await workspace();
  const first = Promise.withResolvers<Response>();
  page.read.mockReturnValueOnce(first.promise);
  const socket = page.sockets[0];
  for (const revision of [1, 2]) {
    await act(async () => socket.onmessage!({ data: JSON.stringify({ revision }) }));
  }
  expect(page.read).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve(new Response(null, { status: 403 })));
  expect(page.text()).toContain('Revision 2');
  expect(socket.close).not.toHaveBeenCalled();
});
