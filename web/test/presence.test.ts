import { expect, test, vi } from 'vitest';
import { sampleJournal, navigate, initialState } from '../src/canvas/journal';
import { localSelection, remoteTargets, encodePresence } from '../src/presence/protocol';
import { parseHeartbeat, presenceContext } from '@activity-logger/core/presence';
import { createElement } from 'react';
import { socketBrowser } from './socket-browser';
import { useCanvasPresence } from '../src/presence/useCanvasPresence';
import { HybridStore } from '../src/canvas/hybrid-store';

test('a mixed local selection distinguishes the private Span, even across a larger range', () => {
  const field = sampleJournal(0)[0];
  const selection = localSelection(field, { startUtf16: 0, endUtf16: field.body.length });
  const frame = encodePresence({
    mode: 'focus', focus: ['local:field'], visible: [], peek: null, streamer_mode: false,
    scope: 'global', filtered: false, local: [{ id: 'local:field', is_secret: false }], selection,
  });
  const snapshot = parseHeartbeat(frame)?.snapshot;
  expect(snapshot).toBeTruthy();
  const context = (secrets: boolean) => presenceContext({ at: 1, snapshot: snapshot! }, 2, secrets, []).context;
  expect(context(true)?.selection?.excerpt).toContain('JuniperQuay');
  expect(context(false)?.selection?.excerpt).toContain('first ferry');
  expect(context(false)?.selection?.excerpt).not.toContain('JuniperQuay');
});
test('remote focus is atomic and ignores inaccessible, malformed, foreign and excessive requests', () => {
  const focus = (...entity_ids: string[]) =>
    remoteTargets(JSON.stringify({ type: 'focus', entity_ids }), id => ['field','route','light'].includes(id));
  expect(focus('local:field','local:private')).toBeUndefined();
  expect(focus('local:field','local:field')).toBeUndefined();
  expect(focus('local:field','local:route','local:light')).toBeUndefined();
  expect(focus(crypto.randomUUID())).toBeUndefined();
  expect(remoteTargets('ack', () => true)).toBeUndefined();
  const ids = focus('local:route','local:light');
  expect(navigate(initialState, { type: 'remote', ids: ids! }).focusIds).toEqual(['route','light']);
});

test('over-budget UTF-8 snapshots keep the permitted center and omit the excerpt', () => {
  const local = Array.from({ length: 50 }, (_, i) => ({ id: 'local:entity' + i, is_secret: false }));
  const frame = encodePresence({
    mode: 'focus', focus: [local[0].id], visible: local.map(item => item.id), peek: null,
    streamer_mode: false, local_only: true, scope: 'global', filtered: false, local,
    selection: { id: local[0].id, parts: [{ text: '森'.repeat(512), is_secret: false }] },
  });
  expect(new TextEncoder().encode(frame).length).toBeLessThanOrEqual(4096);
  expect(parseHeartbeat(frame)?.snapshot).toMatchObject({ selection: null, focus: [local[0].id] });
});

test('off-screen drafts cannot crowd visible local targets out of a heartbeat', () => {
  const local = Array.from({ length: 50 }, (_, i) => ({ id: 'local:' + String(i).padStart(60, '0'), is_secret: false }));
  const visible = [local[1].id, local[2].id];
  const frame = encodePresence({
    mode: 'focus', focus: [local[0].id], visible, peek: null, selection: null,
    streamer_mode: false, local_only: true, scope: 'global', filtered: false, local,
  });
  const snapshot = parseHeartbeat(frame)?.snapshot;
  expect(snapshot?.visible).toEqual(visible);
  expect(snapshot?.local).toEqual(expect.arrayContaining(local.slice(0, 3)));
});

async function presence() {
  const page = socketBrowser();
  const focus = vi.fn();
  const store = new HybridStore(sampleJournal(0), { streamer: false, narrow: false });
  function Canvas() {
    useCanvasPresence({
      state: initialState, visible: [], masked: false, focus,
      store,
    });
    return null;
  }
  await page.mount(createElement(Canvas));
  return { ...page, focus };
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
  socket.onmessage!({ data: JSON.stringify({ type: 'focus', entity_ids: ['local:field'] }) });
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

test('Phase 3 publishes authorized graph targets and restores a blurred mask on reconnect', async () => {
  const page = socketBrowser();
  vi.stubGlobal('location', new URL('https://journal.test/?canvas=1&phase2=1'));
  const id = crypto.randomUUID(), other = crypto.randomUUID(), withdrawn = crypto.randomUUID();
  const graph = new Map([[id, true], [other, true]]);
  const focus = vi.fn();
  const store = new HybridStore([], { streamer: false, narrow: false });
  function Canvas({ phase3, masked }: { phase3: boolean; masked: boolean }) {
    useCanvasPresence({
      state: { ...initialState, focusIds: [id, withdrawn] }, store, graph, phase3, masked, focus,
      visible: [id, other, withdrawn, id], peek: other,
    });
    return null;
  }
  const render = (phase3: boolean, masked = false) => page.mount(createElement(Canvas, { phase3, masked }));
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
