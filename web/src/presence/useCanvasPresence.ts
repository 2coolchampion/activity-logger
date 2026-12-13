import { useLayoutEffect, useRef } from 'react';
import type { PresenceSnapshot } from '@activity-logger/core/presence';
import type { HybridStore } from '../canvas/hybrid-store';
import type { CanvasState } from '../canvas/journal';
import { editorSelection } from '../canvas/LocalEditor';
import { encodePresence, localId, localSelection, remoteTargets } from './protocol';

interface Canvas {
  state: CanvasState;
  peek?: string;
  visible: string[];
  store: HybridStore;
  masked: boolean;
  focus(ids: string[]): void;
}

function snapshot({ state, store, peek, visible, masked }: Canvas): PresenceSnapshot {
  const local: PresenceSnapshot['local'] = [];
  const ids = new Set([...state.focusIds, ...(peek ? [peek] : []), ...visible, ...store.drafts.keys()]);
  for (const id of ids) {
    if (!store.visible(id)) continue;
    local.push({ id: localId(id), is_secret: !!store.drafts.get(id)?.source.isSecret });
    if (local.length === 50) break;
  }
  const allowed = (id: string) => local.some(item => item.id === localId(id));
  let selection: PresenceSnapshot['selection'] = null;
  const element = document.activeElement;
  if (!masked && element instanceof HTMLElement && state.mode === 'focus') {
    const range = editorSelection(element);
    const tile = element.closest<HTMLElement>('[data-peek-entity],[data-slot=center]');
    const id = tile?.dataset.peekEntity ?? tile?.dataset.entity;
    const source = id && allowed(id) && store.drafts.get(id)?.source;
    if (range && source) selection = localSelection(source, range);
  }
  return {
    local, local_only: true, selection, scope: 'global', filtered: !!state.query, mode: state.mode, streamer_mode: masked,
    focus: state.focusIds.filter(allowed).map(localId),
    peek: peek && allowed(peek) ? localId(peek) : null,
    visible: visible.filter(allowed).slice(0, 50).map(localId),
  };
}

const active = () => document.visibilityState === 'visible' && document.hasFocus();
const clear = JSON.stringify({ snapshot: null });

export function useCanvasPresence(canvas: Canvas) {
  const current = useRef(canvas);
  const publish = useRef<(immediate: boolean) => void>(() => {});
  useLayoutEffect(() => {
    const changedPrivacy = current.current.masked !== canvas.masked;
    current.current = canvas;
    publish.current(changedPrivacy);
  });
  useLayoutEffect(() => {
    // The standalone demo stays fully offline unless explicitly opted in.
    if (new URLSearchParams(location.search).get('presence') !== '1') return;
    const url = new URL('/v2/presence/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('tab', crypto.randomUUID());
    let socket: WebSocket | undefined;
    let pending: number | undefined;
    let retry: number | undefined;
    let composing = false;
    let stopped = false;
    let backoff = 1000;
    function send() {
      if (socket?.readyState !== WebSocket.OPEN) return;
      socket.send(active() ? encodePresence(snapshot(current.current)) : clear);
    }
    function schedule(immediate = false) {
      window.clearTimeout(pending);
      if (immediate) send();
      else pending = window.setTimeout(send, 400);
    }
    publish.current = schedule;
    function connect() {
      if (stopped || socket || !navigator.onLine || !active()) return;
      window.clearTimeout(retry);
      const ws = new WebSocket(url);
      socket = ws;
      ws.onopen = () => {
        backoff = 1000;
        schedule();
      };
      ws.onmessage = event => {
        if (ws !== socket || composing || !active() || typeof event.data !== 'string' || event.data === 'ack') return;
        const canvas = current.current;
        const ids = remoteTargets(event.data, id => !!canvas.store.visible(id));
        if (ids) canvas.focus(ids);
      };
      ws.onclose = event => {
        if (ws !== socket) return;
        socket = undefined;
        if (event.code === 1008) stopped = true;
        if (!stopped && active()) {
          retry = window.setTimeout(connect, backoff);
          backoff = Math.min(30000, backoff * 2);
        }
      };
    }
    function activity() {
      connect();
      schedule(!active());
    }
    function disconnect() {
      window.clearTimeout(pending);
      window.clearTimeout(retry);
      socket?.close();
      socket = undefined;
    }
    const start = () => { composing = true; };
    const end = () => { composing = false; activity(); };
    const events = ['focus', 'blur', 'pageshow', 'online', 'pointerdown', 'keydown'];
    for (const name of events) window.addEventListener(name, activity);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('offline', disconnect);
    document.addEventListener('visibilitychange', activity);
    document.addEventListener('selectionchange', activity);
    document.addEventListener('compositionstart', start);
    document.addEventListener('compositionend', end);
    connect();
    return () => {
      stopped = true;
      publish.current = () => {};
      disconnect();
      for (const name of events) window.removeEventListener(name, activity);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('offline', disconnect);
      document.removeEventListener('visibilitychange', activity);
      document.removeEventListener('selectionchange', activity);
      document.removeEventListener('compositionstart', start);
      document.removeEventListener('compositionend', end);
    };
  }, []);
}
