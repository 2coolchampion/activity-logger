import 'fake-indexeddb/auto';
import { emptyReplica, enqueue } from '@activity-logger/core/sync';
import { loadReplica, openReplica, updateReplica } from '../src/sync/replica-db';
import { endTextAccess, enforceExpiry, expiryKey, rememberSelection, streamerMode } from '../src/text-access';
import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { TextOutbox } from '../src/text-outbox';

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
