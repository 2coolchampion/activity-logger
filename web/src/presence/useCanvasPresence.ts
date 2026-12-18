import { useLayoutEffect, useRef } from 'react';
import type { PresenceSnapshot } from '@activity-logger/core/presence';
import type { CanvasState } from '../canvas/navigation';
import { encodePresence, remoteTargets } from './protocol';

interface Canvas {
  state: CanvasState;
  peek?: string;
  visible: string[];
  masked: boolean;
  graph: ReadonlyMap<string, unknown>;
  enabled: boolean;
  workflow?: boolean;
  focus(ids: string[]): void;
}

function snapshot({ state, peek, visible, masked, graph }: Canvas): PresenceSnapshot {
  const summary = { scope: 'global', filtered: !!state.query, mode: state.mode, streamer_mode: masked };
  const allowed = (id: string) => !masked && graph.has(id);
  return {
    ...summary, local: [], local_only: false, selection: null,
    focus: state.focusIds.filter(allowed),
    peek: peek && allowed(peek) ? peek : null,
    visible: [...new Set(visible.filter(allowed))].slice(0, 50),
  };
}

const active = () => document.visibilityState === 'visible' && document.hasFocus();
const clear = JSON.stringify({ snapshot: null });

export function useCanvasPresence(canvas: Canvas) {
  const current = useRef(canvas);
  const publish = useRef<(immediate: boolean) => void>(() => {});
  useLayoutEffect(() => {
    const changedPrivacy = current.current.masked !== canvas.masked;
    const changedView = current.current.workflow !== canvas.workflow;
    current.current = canvas;
    publish.current(changedPrivacy || changedView);
  });
  useLayoutEffect(() => {
    if (!canvas.enabled) return;
    const url = new URL('/v2/presence/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('tab', crypto.randomUUID());
    let socket: WebSocket | undefined;
    let pending: number | undefined;
    let retry: number | undefined;
    let composing = false;
    let publishedMask = false;
    let stopped = false;
    let backoff = 1000;
    let offlineLatched = false;
    const isOffline = () => offlineLatched || navigator.onLine === false;
    const needed = () => active() || current.current.masked;
    function send(ws: WebSocket) {
      if (stopped || socket !== ws || isOffline() || ws.readyState !== WebSocket.OPEN) return;
      const canvas = current.current;
      if (active()) {
        ws.send(encodePresence(snapshot(canvas)));
        publishedMask = canvas.masked;
        return;
      }
      // Restore the socket's privacy state on a background reconnect without
      // claiming a visible View. Null clears focus but preserves the mask.
      if (canvas.masked && !publishedMask) ws.send(encodePresence({
        mode: canvas.state.mode, scope: 'global', filtered: false, streamer_mode: true,
        local_only: false, local: [], selection: null, focus: [], peek: null, visible: [],
      }));
      publishedMask ||= canvas.masked;
      ws.send(clear);
    }
    function schedule(immediate = false) {
      window.clearTimeout(pending);
      const ws = socket;
      if (stopped || !ws || isOffline()) return;
      if (immediate) send(ws);
      else pending = window.setTimeout(() => send(ws), 400);
    }
    publish.current = schedule;
    function cancelRetry() {
      window.clearTimeout(retry);
      retry = undefined;
    }
    function connect() {
      if (stopped || socket || retry !== undefined || isOffline() || !needed()) return;
      const ws = new WebSocket(url);
      socket = ws;
      publishedMask = false;
      ws.onopen = () => {
        if (stopped || socket !== ws || isOffline()) return;
        backoff = 1000;
        schedule(current.current.masked);
      };
      ws.onmessage = event => {
        if (stopped || socket !== ws || isOffline()) return;
        if (composing || !active() || typeof event.data !== 'string' || event.data === 'ack') return;
        const canvas = current.current;
        const ids = remoteTargets(event.data, id => !canvas.masked && canvas.graph.has(id));
        if (ids) canvas.focus(ids);
      };
      ws.onclose = event => {
        if (stopped || socket !== ws) return;
        window.clearTimeout(pending);
        socket = undefined;
        if (event.code === 1008) stopped = true;
        if (!stopped && !isOffline() && needed()) {
          retry = window.setTimeout(() => {
            retry = undefined;
            connect();
          }, backoff);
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
      cancelRetry();
      const ws = socket;
      socket = undefined;
      ws?.close();
    }
    function offline() {
      offlineLatched = true;
      disconnect();
    }
    function online() {
      offlineLatched = false;
      cancelRetry();
      activity();
    }
    const start = () => { composing = true; };
    const end = () => { composing = false; activity(); };
    const events = ['focus', 'blur', 'pageshow', 'pointerdown', 'keydown'];
    for (const name of events) window.addEventListener(name, activity);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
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
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', activity);
      document.removeEventListener('selectionchange', activity);
      document.removeEventListener('compositionstart', start);
      document.removeEventListener('compositionend', end);
    };
  }, [canvas.enabled]);
}
