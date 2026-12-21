import { expect, test, vi } from 'vitest';
import { navigate, initialState } from '../src/canvas/navigation';
import { remoteTargets } from '../src/presence/protocol';
import { parseHeartbeat } from '@activity-logger/core/presence';
import { createElement } from 'react';
import { socketBrowser } from './socket-browser';
import { useCanvasPresence } from '../src/presence/useCanvasPresence';

test('remote focus rejects local, unauthorized, duplicate and excessive targets atomically', () => {
  const a = crypto.randomUUID(), b = crypto.randomUUID(), c = crypto.randomUUID();
  const focus = (...entity_ids: string[]) =>
    remoteTargets(JSON.stringify({ type: 'focus', entity_ids }), id => id === a || id === b || id === c);
  expect(focus(a, crypto.randomUUID())).toBeUndefined();
  expect(focus(a, a)).toBeUndefined();
  expect(focus(a, b, c)).toBeUndefined();
  expect(focus('local:field')).toBeUndefined();
  expect(remoteTargets('ack', () => true)).toBeUndefined();
  expect(navigate(initialState, { type: 'remote', ids: focus(a, b)! }).focusIds).toEqual([a, b]);
});

async function presence() {
  const page = socketBrowser();
  const focus = vi.fn();
  const id = crypto.randomUUID();
  function Canvas() {
    useCanvasPresence({
      state: initialState, visible: [], masked: false, focus,
      graph: new Map([[id, true]]), enabled: true,
    });
    return null;
  }
  await page.mount(createElement(Canvas));
  return { ...page, focus, id };
}

test('a late presence open cannot publish on a replacement or reset its backoff', async () => {
  const page = await presence();
  const old = page.sockets[0];
  old.finish();
  page.advance(1000);
  const replacement = page.sockets[1];
  old.onopen!();
  page.advance(400);
  expect.soft(replacement.send).not.toHaveBeenCalled();
  replacement.finish();
  page.advance(1999);
  expect(page.sockets).toHaveLength(2);
  page.advance(1);
  expect(page.sockets).toHaveLength(3);
});

test('presence latches offline before navigator changes despite focus and input', async () => {
  const page = await presence();
  const old = page.sockets[0];
  old.onopen!();
  page.event('offline');
  expect(old.close).toHaveBeenCalledOnce();
  page.event('focus');
  page.event('keydown');
  page.advance(5000);
  expect(page.sockets).toHaveLength(1);
  await page.event('online');
  expect(page.sockets).toHaveLength(2);
  page.sockets[1].onopen!();
  page.advance(400);
  expect(page.sockets[1].send).toHaveBeenCalledOnce();
});

test('presence ignores offline commands and does not retry after an offline close', async () => {
  const page = await presence();
  const socket = page.sockets[0];
  page.network.onLine = false;
  socket.onmessage!({ data: JSON.stringify({ type: 'focus', entity_ids: [page.id] }) });
  socket.finish();
  expect.soft(page.focus).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test('presence cancels pending sends on denial and ignores subsequent activity', async () => {
  const page = await presence();
  const socket = page.sockets[0];
  socket.onopen!();
  socket.finish(1008);
  page.event('focus');
  expect(vi.getTimerCount()).toBe(0);
  expect(page.sockets).toHaveLength(1);
});

test('keydown respects successive presence retry deadlines after abnormal closes', async () => {
  const page = await presence();
  for (const delay of [1000, 2000, 4000]) {
    const count = page.sockets.length;
    page.sockets[count - 1].finish(1006);
    page.advance(delay / 2);
    page.event('keydown');
    page.advance(delay / 2 - 1);
    expect(page.sockets).toHaveLength(count);
    page.advance(1);
    expect(page.sockets).toHaveLength(count + 1);
  }
});

test('online explicitly cancels presence backoff and reconnects once', async () => {
  const page = await presence();
  page.sockets[0].finish(1006);
  page.advance(500);
  await page.event('online');
  expect(page.sockets).toHaveLength(2);
  page.advance(400); // Flush the normal presence send before the original retry deadline.
  expect(vi.getTimerCount()).toBe(0);
  page.advance(500);
  expect(page.sockets).toHaveLength(2);
});

test('Canvas presence publishes authorized graph targets and restores a blurred mask on reconnect', async () => {
  const page = socketBrowser();
  const id = crypto.randomUUID(), other = crypto.randomUUID(), withdrawn = crypto.randomUUID();
  const graph = new Map([[id, true], [other, true]]);
  const focus = vi.fn();
  function Canvas({ presenceEnabled, masked }: { presenceEnabled: boolean; masked: boolean }) {
    useCanvasPresence({
      state: { ...initialState, focusIds: [id, withdrawn] }, graph, enabled: presenceEnabled, masked, focus,
      visible: [id, other, withdrawn, id], peek: other,
    });
    return null;
  }
  const render = (presenceEnabled: boolean, masked = false) => page.mount(createElement(Canvas, { presenceEnabled, masked }));
  await render(false);
  expect(page.sockets).toHaveLength(0);
  await render(true);
  const socket = page.sockets[0];
  socket.onopen!();
  page.advance(400);
  expect(parseHeartbeat(socket.send.mock.calls[0][0])?.snapshot).toMatchObject({
    focus: [id], visible: [id, other], peek: other, local_only: false, local: [], selection: null,
  });
  for (const target of [withdrawn, 'local:' + id, other])
    socket.onmessage!({ data: JSON.stringify({ type: 'focus', entity_ids: [target] }) });
  expect(focus.mock.calls).toEqual([[[other]]]);
  await render(true, true);
  expect(parseHeartbeat(socket.send.mock.calls.at(-1)![0])?.snapshot).toMatchObject({
    streamer_mode: true, visible: [], focus: [], peek: null,
  });
  document.hasFocus = () => false;
  page.event('blur');
  expect(parseHeartbeat(socket.send.mock.calls.at(-1)![0])).toEqual({ snapshot: null });
  expect(socket.close).not.toHaveBeenCalled();
  socket.finish();
  page.advance(1000);
  const next = page.sockets[1];
  next.onopen!();
  expect(next.send.mock.calls.map(([raw]) => parseHeartbeat(raw)?.snapshot)).toEqual([
    expect.objectContaining({ streamer_mode: true, visible: [] }), null,
  ]);
  await render(false, true);
  expect(next.close).toHaveBeenCalledOnce();
});
