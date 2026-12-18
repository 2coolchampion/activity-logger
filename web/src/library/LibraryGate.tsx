import { createContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { PartitionChanged, clearAllReplicas, clearTextQueues, openReplica, partitionChannel } from './replica-db';
import { enforceExpiry } from './expiry';
import { readPrivacy } from '../canvas/privacy';
import { buildIndex, validIndex } from './offline-search';
import {
  attachIndex, clearLibrary, discardIndex, libraryEpoch, libraryTransaction, recordPair, replaceLibrary,
  type LibrarySnapshot,
} from './cache';
import { libraryClient, listSources, type Client } from './client';
import { projectLibrary } from './projection';
import './library.css';

const key = 'canvas-library-session';
const pendingLogout = 'canvas-library-logout';
type State = LibrarySnapshot & { searchPartition?: string; actions: string[]; online: boolean; refreshing: boolean };
type PullStatus = 'checking' | 'failed' | 'ready';
export const PullStatusContext = createContext<PullStatus>('ready');
export type Library = State & ReturnType<typeof projectLibrary> & {
  client: Client;
  refresh: () => void;
  setOfflineSearch: (enabled: boolean) => void;
  logout: () => void;
  pair: (a: string, b: string) => ReturnType<typeof recordPair>;
};

function restrictedSession(auth: Awaited<ReturnType<Client['session']>>) {
  if (auth?.authenticated !== true || typeof auth.tenant_id !== 'string' || !auth.tenant_id || auth.allow_secret) return;
  const expires = Date.parse(auth.expires_at);
  if (!(expires > Date.now())) return;
  // Owner sessions bind the actor to the tenant. Also honor explicit account
  // and policy identifiers if supplied by the session endpoint.
  const account = auth.account_id ?? auth.actor_id ?? auth.tenant_id;
  return { session: JSON.stringify([auth.tenant_id, expires, account, auth.policy_fingerprint]), expires,
    restricted: auth.allow_secret === false };
}

function unmasked() {
  const privacy = readPrivacy();
  return !privacy.streamer && !privacy.narrow;
}

function partition(session: string, actions: string[]) {
  if (actions.includes('source_list') && actions.includes('read_skill'))
    return JSON.stringify([session, 'restricted-owner', [...actions].sort()]);
}

function matchesSession(sessionKey: string, policy: string) {
  try {
    const [session, , actions] = JSON.parse(policy);
    return session === sessionKey && Array.isArray(actions) &&
      partition(session, actions) === policy;
  } catch { return false; }
}

export function connect(db: IDBDatabase, publish: (state?: State) => void, notice: (message: string) => void,
  statusChanged: (status: PullStatus) => void = () => {}) {
  let current: State | undefined;
  let stopped = false;
  let requested: string | undefined;
  let indexing: AbortController | undefined;
  let leavingOffline = false;
  let reconnectPending = false;
  let request: AbortController | undefined;
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout>;
  let deadline: (() => void) | undefined;
  const lifetime = new AbortController();
  const channel = new BroadcastChannel('canvas-library');
  const partitions = partitionChannel(db);
  function disconnect() {
    indexing?.abort();
    request?.abort();
    clearTimeout(reconnect);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
      socket = undefined;
    }
  }
  function stop() {
    stopped = true;
    disconnect();
    lifetime.abort();
    deadline?.();
    channel.close();
    partitions?.close();
    db.close();
  }
  function forget(message = 'Sign in to open your workspace.', purge = true) {
    if (stopped) return;
    stop();
    sessionStorage.removeItem(key);
    publish();
    notice(message);
    if (purge) void clearLibrary().catch(() => notice('Unable to clear offline storage.'));
  }
  function clearMatches() {
    requested = undefined;
    indexing?.abort();
    if (current?.offline) {
      current = { ...current, offline: undefined };
      publish(current);
    }
  }
  function setOfflineSearch(enabled: boolean) {
    if (stopped) return;
    if (!enabled) {
      clearMatches();
      void discardIndex(db).catch(() => forget('Unable to clear offline storage.'));
    } else if (current?.online && current.searchPartition && unmasked()) {
      requested = current.searchPartition;
      void refresh();
    }
  }
  channel.onmessage = ({ data }) => data === 'discard-index' ? clearMatches() : forget(undefined, false);
  if (partitions) partitions.onmessage = ({ data }) => {
    if (data.all || (current && JSON.parse(current.session)[0] === data.tenantId)) forget(undefined, false);
  };
  const client = libraryClient(lifetime.signal, status => {
    if (status === 401) forget('Access changed. Sign in again.');
    else void checkAccess();
  });
  function checkAccess() {
    if (!leavingOffline && !request && current?.online && navigator.onLine) void pull(true);
  }
  const timer = setInterval(checkAccess, 60000);
  lifetime.signal.addEventListener('abort', () => clearInterval(timer));
  window.addEventListener('focus', checkAccess, { signal: lifetime.signal });
  function listen(reconnecting = false) {
    if (socket || stopped || !navigator.onLine) return;
    const url = new URL('/v2/sync/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    // Pull after the subscription resumes so events missed during the handshake
    // are covered, without clearing the Canvas on each failed connection attempt.
    if (reconnecting) socket.onopen = () => void refresh();
    socket.onmessage = ({ data }) => {
      if (data !== 'pong') void refresh();
    };
    socket.onclose = event => {
      socket = undefined;
      if (event.code === 1008) return forget('Access ended.');
      if (!stopped && navigator.onLine) reconnect = setTimeout(() => listen(true), 3000);
    };
  }
  function show(next: State) {
    deadline?.();
    current = next;
    publish(next);
    deadline = enforceExpiry(next.expires, () => forget('Session expired. Sign in again.'));
  }
  async function populate(state: State) {
    const consent = state.offline;
    if (!consent || !unmasked() || state.expires <= Date.now()) return;
    const controller = indexing = new AbortController();
    const active = () => !controller.signal.aborted && current === state && state.expires > Date.now() && unmasked();
    try {
      const index = await buildIndex(state.items, consent.partition, consent.generation, controller.signal);
      if (!active()) return;
      const saved = await attachIndex(db, index);
      if (active()) show({ ...state, offline: saved?.offline?.index === index ? saved.offline : undefined });
    } catch {
      // Encoder and quota failures leave the lexical replica intact.
      if (active()) setOfflineSearch(false);
    }
  }
  function withdraw() {
    indexing?.abort();
    sessionStorage.removeItem(key);
    hideContent();
  }
  function hideContent() {
    if (current) {
      current = { ...current, offline: undefined, items: [], history: [], online: false, refreshing: true };
      publish(current);
    }
  }
  function refresh() {
    if (stopped) return;
    leavingOffline = false;
    // A surviving page must revalidate even if it went offline again.
    if (reconnectPending) sessionStorage.removeItem(key);
    reconnectPending = false;
    return pull(false);
  }
  async function pull(background: boolean) {
    if (stopped) return;
    if (navigator.onLine) request?.abort();
    else disconnect();
    request = new AbortController();
    const { signal } = request;
    // A stalled background request must not block all future checks.
    const api = libraryClient(background ? AbortSignal.any([signal, AbortSignal.timeout(55000)]) : signal);
    statusChanged('checking');
    let preserveCache = background;
    let readingOffline = false;
    try {
      // A disconnected sign-out clears the replica immediately. Never resume
      // that cookie on a reload while the server logout is still pending.
      if (localStorage.getItem(pendingLogout))
        return forget('Signed out locally. Sign in again to open your workspace.', false);
      if (!navigator.onLine) {
        readingOffline = true;
        const cached = await libraryTransaction(db);
        readingOffline = false;
        if (signal.aborted || navigator.onLine) return;
        if (cached && (!Number.isFinite(cached.expires) || cached.expires <= Date.now() ||
          JSON.parse(cached.session)[1] !== cached.expires))
          return forget('Session expired. Connect to sign in.');
        if (!cached || cached.refreshing || cached.session !== sessionStorage.getItem(key))
          return forget('Connect to sign in.', false);
        const offline = cached.offline;
        const state = { ...cached, offline: undefined, online: false, actions: [], refreshing: false };
        // Lexical search need not wait for integrity checks.
        statusChanged('ready');
        show(state);
        if (offline) {
          const controller = indexing = new AbortController();
          const valid = offline.index && unmasked() && matchesSession(cached.session, offline.partition) &&
            await validIndex(offline.index, cached.items, offline.partition, offline.generation);
          if (signal.aborted || controller.signal.aborted || navigator.onLine || current !== state) return;
          if (valid && unmasked() && cached.expires > Date.now()) show({ ...state, offline });
          else await discardIndex(db, offline.generation).catch(() => notice('Unable to clear offline search.'));
        }
        return;
      }
      // Explicit invalidations and reconnects withdraw content immediately.
      // Routine checks leave the last authorized snapshot usable while offline.
      if (!background) withdraw();
      const epoch = await libraryEpoch(db);
      if (signal.aborted) return;
      const fence = () => libraryTransaction(db, old => {
        if (old?.offline) delete old.offline.index;
        return old && { ...old, items: [], refreshing: true };
      }, epoch);
      if (!background) await fence();
      const identity = restrictedSession(await api.session());
      if (signal.aborted) return;
      if (!identity) return forget('Sign in to open your workspace.');
      const { session, expires } = identity;
      if (current && current.session !== session) return forget('Session changed. Sign in again.');
      const actions = (await api.discover()).actions.map(action => action.name);
      if (signal.aborted) return;
      if (!actions.includes('source_list')) return forget('Sync is disabled.');
      const searchPartition = identity.restricted ? partition(session, actions) : undefined;
      const changedPolicy = background && current?.searchPartition !== searchPartition;
      if (changedPolicy) {
        preserveCache = false;
        withdraw();
        await fence();
        if (signal.aborted) return;
      }
      listen();
      const items = await listSources(api);
      if (signal.aborted) return;
      // Protection and derived metadata can change without a source revision.
      const unchanged = background && !changedPolicy && JSON.stringify(current?.items) === JSON.stringify(items);
      if (background && !changedPolicy && !unchanged) {
        preserveCache = false;
        withdraw();
        await fence();
        if (signal.aborted) return;
      }
      // Cookies may have changed between pages. Never cache a mixed-account pull.
      const confirmed = restrictedSession(await api.session());
      if (signal.aborted) return;
      if (confirmed?.session !== session || confirmed.restricted !== identity.restricted || expires <= Date.now())
        return forget('Session changed. Sign in again.');
      if (unchanged && JSON.stringify(current?.actions) === JSON.stringify(actions)) return statusChanged('ready');
      const snapshot = await libraryTransaction(db, old => {
        const next = replaceLibrary(old, session, expires, items);
        if (!signal.aborted && searchPartition && unmasked() &&
          (requested === searchPartition || old?.offline?.partition === searchPartition))
          return { ...next, offline: { partition: searchPartition, generation: crypto.randomUUID() } };
        return next;
      }, epoch);
      if (signal.aborted || !snapshot) return;
      sessionStorage.setItem(key, session);
      requested = undefined;
      const state = { ...snapshot, searchPartition, actions, online: true, refreshing: false };
      statusChanged('ready');
      show(state);
      if (state.offline) void populate(state);
    } catch (error) {
      if (!signal.aborted) {
        // A read-only transaction has no epoch check. Its abort during
        // navigation is not evidence of a partition change.
        if (readingOffline && leavingOffline) return hideContent();
        if (error instanceof PartitionChanged) return forget('Session changed. Sign in again.', false);
        const status = error instanceof Error && 'status' in error ? error.status : undefined;
        if (preserveCache && (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError') ||
          status === 429 || (typeof status === 'number' && status >= 500))) {
          statusChanged('failed');
          return;
        }
        forget(status === 401 ? 'Sign in to open your workspace.' : 'Workspace unavailable. Sign in or reconnect.');
      }
    } finally {
      if (request?.signal === signal) request = undefined;
    }
  }
  async function logout() {
    if (stopped) return;
    forget('', false);
    clearTextQueues(sessionStorage);
    sessionStorage.removeItem('activity-graph-session');
    try {
      try { localStorage.setItem(pendingLogout, '1'); }
      finally { await clearAllReplicas(); }
      await libraryClient().logout();
      localStorage.removeItem(pendingLogout);
      notice('Signed out.');
    } catch { notice('Could not finish signing out. Reconnect and retry.'); }
  }
  // Chrome can briefly report online during an offline reload. Even a
  // timer can run before pagehide, while the next document shares our key.
  window.addEventListener('beforeunload', e => {
    leavingOffline = !navigator.onLine && !e.defaultPrevented;
  }, { signal: lifetime.signal });
  function connectivityChanged(event: Event) {
    if (!leavingOffline) return refresh();
    reconnectPending ||= event.type === 'online' || navigator.onLine;
    disconnect();
    hideContent();
  }
  // Navigation failure or renewed interaction means this document survived.
  // Input also covers browsers without the Navigation API.
  function resumeIfStillHere() {
    if (leavingOffline) void refresh();
  }
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener('navigateerror', resumeIfStillHere, { signal: lifetime.signal });
  for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, resumeIfStillHere, { signal: lifetime.signal, capture: true });
  }
  window.addEventListener('online', connectivityChanged, { signal: lifetime.signal });
  window.addEventListener('offline', connectivityChanged, { signal: lifetime.signal });
  window.addEventListener('pagehide', e => {
    if (!e.persisted) stop();
    else { disconnect(); hideContent(); }
  }, { signal: lifetime.signal });
  window.addEventListener('pageshow', e => {
    if (e.persisted) void refresh();
  }, { signal: lifetime.signal });
  void refresh();
  return {
    stop, refresh, client, logout, setOfflineSearch,
    pair: (a: string, b: string) => recordPair(db, current!.session, a, b),
  };
}

export default function LibraryGate({ children }: { children: (library: Library) => ReactNode }) {
  const [pullStatus, setPullStatus] = useState<PullStatus>('checking');
  const [state, publish] = useState<State>();
  const [connection, setConnection] = useState<ReturnType<typeof connect>>();
  const [notice, setNotice] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let disposed = false;
    let handle: ReturnType<typeof connect> | undefined;
    void openReplica().then(db => {
      if (disposed) return db.close();
      handle = connect(db, publish, setNotice, setPullStatus);
      setConnection(handle);
    }).catch(() => setNotice('Offline storage unavailable.'));
    return () => { disposed = true; handle?.stop(); };
  }, [attempt]);
  const library = useMemo(() => state && connection && ({ ...connection, ...state, ...projectLibrary(state.items) }),
    [connection, state]);
  if (library) return <PullStatusContext value={pullStatus}>{children(library)}</PullStatusContext>;
  return <div className="library-login library-form">
    <h1>Sign in</h1>
    <p role="status">{notice || 'Opening Canvas…'}</p>
    {notice && <form autoComplete="off" onSubmit={async e => {
      e.preventDefault();
      const fields = new FormData(e.currentTarget);
      setNotice('');
      try {
        await libraryClient().login(String(fields.get('code')), {
          media: fields.has('media'), providers: fields.has('providers'), candyAdmin: fields.has('admin'),
          playbooks: fields.has('playbooks'),
        });
        retry(n => n + 1);
      } catch { setNotice('Could not sign in. Check your code and connection.'); }
    }}>
      <label>Owner code<input type="password" name="code" required /></label>
      <label><input type="checkbox" name="media" /> Allow private media uploads</label>
      <label><input type="checkbox" name="providers" /> Allow Workers AI and Google Gemini to process permitted text, media and queries. Candy may incur charges.</label>
      <label><input type="checkbox" name="admin" /> Manage Candy prompts, spending and models</label>
      <label><input type="checkbox" name="playbooks" /> Allow Playbook execution, including Sensor refresh,
        deployment and eligible Candy generation and canaries</label>
      <p>Offline access lasts until this session expires and reflects the last authorized sync.</p>
      <button className="primary">Sign in</button>
    </form>}
  </div>;
}
