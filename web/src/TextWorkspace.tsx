import { discardIndex } from './library/cache';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loroEngine } from '@activity-logger/text-stream';
import { filterText, selectionPreview, visibleRecords } from '@activity-logger/core/secret-redaction';
import type { SyncSnapshot, TextProjection } from '@activity-logger/core';
import { bindStream, type EditorInfo } from './prosemirror-text-stream';
import { endTextAccess, enforceExpiry, expiryKey, isStreamerMode, modeKey, rememberSelection, restoreTextMode, selectedKey, streamerMode } from './text-access';
import { partitionChannel } from './sync/replica-db';
import { TextOutbox } from './text-outbox';
import { createWebActions } from './v2-actions';

const client = createWebActions({ baseUrl: location.origin, fetch: window.fetch.bind(window) });

function Preview({ projection, mask }: { projection: TextProjection; mask: boolean }) {
  const safe = filterText(projection, mask);
  return (
    <>
      <pre>{selectionPreview(safe, 0, safe.plain_text.length, mask)}</pre>
      {safe.spans.map((s) => (
        <p key={s.span_id}>
          {s.label} · UTF-16 {s.start_utf16}–{s.end_utf16} · Unicode {s.start_unicode}–{s.end_unicode}
        </p>
      ))}
    </>
  );
}

function hasAccess(session: string, mask: boolean) {
  return !!session && isStreamerMode(sessionStorage) === mask &&
    Number(sessionStorage.getItem(expiryKey)) > Date.now();
}

function denied(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error &&
    (error.status === 401 || error.status === 403);
}

const pauseMessages = {
  4009: 'A protected edit conflicted. Sync paused for this view. Copy pending edits before signing out.',
  1009: 'Update exceeds 512 KiB. Sync paused for this view. Copy your pending edits before signing out.',
};

type Access = { session: string; revoke: () => void; isOffline: () => boolean };
function Editor({ id, view, session, revoke, isOffline }: Access & { id: string; view: string }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof bindStream> | null>(null);
  const [info, setInfo] = useState<EditorInfo>({ anchor: 0, head: 0, text: '', queued: 0 });
  const [revision, setRevision] = useState<number>();
  // Use the queue's session/entity/view suffix so clearTextQueues purges both on revocation.
  const key = [session, id, view].join(':');
  const pauseKey = 'paused:' + key;
  const [pause, setPause] = useState(() => {
    const code = Number(sessionStorage.getItem(pauseKey));
    return code === 4009 || code === 1009 ? pauseMessages[code] : undefined;
  });
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');
  const [projection, setProjection] = useState<TextProjection>();

  useLayoutEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let socket: WebSocket | undefined;
    let paused = sessionStorage.getItem(pauseKey) !== null;
    const canConnect = () => !disposed && !paused && !isOffline() && hasAccess(session, false);
    // Keep unacknowledged Loro updates in causal order across a tab reload.
    // Their content hash is the same operation ID on every transmission.
    const queue: number[][] = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    setPending(queue.length);
    function persist() {
      // Late socket or composition events must not recreate purged queues.
      if (disposed || !hasAccess(session, false)) return;
      setPending(queue.length);
      if (queue.length) sessionStorage.setItem(key, JSON.stringify(queue));
      else sessionStorage.removeItem(key);
    }
    const outbox = new TextOutbox(queue, (bytes) => {
      if (canConnect() && socket?.readyState === WebSocket.OPEN) socket.send(bytes);
      else socket?.close();
    });
    function closeSocket() {
      clearTimeout(timer);
      const ws = socket;
      socket = undefined;
      outbox.disconnect();
      ws?.close();
      if (!disposed) setRevision(undefined);
    }
    function connect() {
      if (socket || !canConnect()) return;
      clearTimeout(timer);
      const ws = new WebSocket('/v2/text/' + id + '/ws');
      socket = ws;
      ws.binaryType = 'arraybuffer';
      let initial = true;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        // Only the first snapshot can release queued edits.
        if (!canConnect()) closeSocket();
      };
      ws.onmessage = ({ data }) => {
        if (disposed || socket !== ws || !canConnect()) return;
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (outbox.acknowledge(message.ack)) {
            persist();
            void outbox.send();
          }
          if (message.revision !== undefined) setRevision(message.revision);
          return;
        }
        const snapshot = new Uint8Array(data);
        if (!editor.current) {
          const doc = loroEngine.create(snapshot);
          for (const bytes of queue) doc.applyUpdate(Uint8Array.from(bytes));
          editor.current = bindStream(
            host.current!,
            doc,
            (update) => {
              queue.push(Array.from(update));
              persist();
              void outbox.send();
            },
            setInfo,
          );
        } else editor.current.receive(snapshot);
        if (initial) {
          initial = false;
          persist();
          void outbox.connected();
        }
      };
      ws.onclose = (event) => {
        if (disposed || socket !== ws) return;
        socket = undefined;
        outbox.disconnect();
        setRevision(undefined);
        if (!hasAccess(session, false)) return;
        if (event.code === 1008) {
          revoke();
        } else if (event.code === 4009 || event.code === 1009) {
          paused = true;
          sessionStorage.setItem(pauseKey, String(event.code));
          setPause(pauseMessages[event.code]);
        } else if (canConnect()) timer = setTimeout(connect, 1000);
      };
    }
    window.addEventListener('offline', closeSocket);
    window.addEventListener('online', connect);
    connect();
    return () => {
      disposed = true;
      window.removeEventListener('offline', closeSocket);
      window.removeEventListener('online', connect);
      closeSocket();
      editor.current?.destroy();
      editor.current = null;
    };
  }, [key, pauseKey, id, session, revoke, isOffline]);
  useLayoutEffect(() => {
    let active = true;
    setProjection(undefined);
    if (revision && hasAccess(session, false))
      void client
        .invoke('text_read', { entity_id: id })
        .then((row) => {
          if (active && hasAccess(session, false) && row.revision === revision) setProjection(row);
        })
        .catch((error) => {
          if (active && hasAccess(session, false) && denied(error)) revoke();
        });
    return () => {
      active = false;
    };
  }, [id, session, revision, revoke]);

  const start = Math.min(info.anchor, info.head),
    end = Math.max(info.anchor, info.head);
  const ready = revision !== undefined && !pending && !info.queued && start !== end;
  async function promote(is_secret: boolean) {
    if (!ready) return;
    const input = {
      entity_id: id,
      start_utf16: start,
      end_utf16: end,
      base_revision: revision,
      is_secret,
      operation_id: crypto.randomUUID(),
    };
    setError('');
    try {
      await client.invoke('text_promote', input).catch(() => client.invoke('text_promote', input));
    } catch {
      setError('Promotion failed. Check the selection and try again.');
    }
  }
  return (
    <section data-testid={'editor-' + view}>
      <h2>{view === 'primary' ? 'Primary View' : 'Second View · Transclusion'}</h2>
      <div className="actions" onMouseDown={(e) => e.preventDefault()}>
        <button onClick={() => editor.current?.undo()}>Undo</button>
        <button onClick={() => editor.current?.redo()}>Redo</button>
        <button disabled={!ready} onClick={() => void promote(false)}>
          Promote selection
        </button>
        <button disabled={!ready} onClick={() => void promote(true)}>
          Promote #secret
        </button>
      </div>
      <div ref={host} className="surface" />
      <footer>
        <span>
          UTF-16 {start}–{end} · {info.text.slice(start, end)}
        </span>
        <span>
          {pause ? 'Paused' : revision === undefined ? 'Connecting…' : 'Revision ' + revision} · {pending} pending
        </span>
      </footer>
      {error && <p role="alert">{error}</p>}
      {pause && <p role="alert">{pause}</p>}
      {projection && <Preview projection={projection} mask={false} />}
    </section>
  );
}

function Journal({ session, mask, revoke, publicSelection, isOffline }: Access & {
  mask: boolean;
  publicSelection: { current: string };
}) {
  const [snapshot, setSnapshot] = useState<SyncSnapshot>();
  const [id, select] = useState(sessionStorage.getItem(selectedKey) ?? publicSelection.current);
  const [error, setError] = useState('');
  const projectionGen = useRef(0);
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      clearTimeout(timer);
      if (!hasAccess(session, mask)) return;
      const request = ++projectionGen.current;
      const current = () => request === projectionGen.current && hasAccess(session, mask);
      try {
        const response = await fetch('/v2/sync?streamer_mode=' + (mask ? '1' : '0'));
        if (!current()) return;
        if (response.status === 401 || response.status === 403) return revoke();
        if (!response.ok) throw Error();
        const result = await response.json();
        if (!current()) return;
        setSnapshot(result.snapshot);
        setError('');
        if (mask || isOffline()) timer = setTimeout(load, 2000);
      } catch {
        if (!current()) return;
        setSnapshot(undefined);
        setError('Projection unavailable.');
        timer = setTimeout(load, 1000);
      }
    }
    window.addEventListener('online', load);
    void load();
    return () => {
      projectionGen.current++;
      window.removeEventListener('online', load);
      clearTimeout(timer);
    };
  }, [id, session, mask, revoke, isOffline]);

  const entities = visibleRecords(snapshot?.entities ?? [], mask);
  const current = entities.find((e) => e.entity_id === id);
  useEffect(() => {
    if (snapshot) publicSelection.current = rememberSelection(sessionStorage, current, mask);
  }, [current, mask, snapshot, publicSelection]);
  const stream = snapshot?.textStreams?.find((s) => s.entity_id === id);
  return (
    <>
      <div className="actions">
        {!mask && (
          <button
            onClick={async () => {
              try {
                const created = await client.invoke('entity_create', { operation_id: crypto.randomUUID() });
                select(created.entity_id);
              } catch {
                setError('Could not create entity.');
              }
            }}
          >
            Create entity
          </button>
        )}
        <select aria-label="Entity" value={current ? id : ''} onChange={(e) => select(e.target.value)}>
          <option value="">Select entity</option>
          {entities.map((e) => (
            <option key={e.entity_id}>{e.entity_id}</option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error}</p>}
      {current && (
        <>
          {visibleRecords(snapshot?.traits ?? [], mask, current.is_secret)
            .filter((t) => t.entity_id === id)
            .map((t) => (
              <p key={t.trait_name + t.scope}>
                {t.trait_name} · {JSON.stringify(t.data)}
              </p>
            ))}
          <div className="views">
            {['primary', 'secondary'].map((view) =>
              mask ? (
                <section key={view}>
                  <h2>Protected view</h2>
                  {stream && <Preview projection={stream} mask />}
                </section>
              ) : (
                <Editor key={id + view} id={id} view={view} session={session} revoke={revoke} isOffline={isOffline} />
              ),
            )}
          </div>
        </>
      )}
    </>
  );
}

export default function TextWorkspace() {
  // Undefined boots from the cookie. Null stays signed out until explicit login.
  const [session, setSession] = useState<string | null>();
  const [error, setError] = useState('');
  const [mask, setMask] = useState(() => restoreTextMode(sessionStorage));
  // Keep the latch across entity changes and editors mounted after the event.
  const offlineLatched = useRef(false);
  const isOffline = useCallback(() => offlineLatched.current || navigator.onLine === false, []);
  useLayoutEffect(() => {
    const offline = () => { offlineLatched.current = true; };
    const online = () => { offlineLatched.current = false; };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, []);
  const publicSelection = useRef('');
  const generation = useRef(0);
  const forget = useCallback((reason: 'denied' | 'logout' = 'denied') => {
    generation.current++;
    publicSelection.current = '';
    void endTextAccess(sessionStorage, reason).catch(() => setError('Access ended. Could not clear offline storage.'));
    setSession(null);
    setError('Access ended. Sign in again.');
  }, []);
  const signedIn = useCallback(
    (result: { tenant_id: string; expires_at: string; allow_secret: boolean }) => {
      const expiresAt = Date.parse(result.expires_at);
      if (!result.allow_secret || !(expiresAt > Date.now())) return forget();
      generation.current++;
      sessionStorage.setItem(expiryKey, String(expiresAt));
      setSession(result.tenant_id + ':' + result.expires_at);
      setError('');
    },
    [forget],
  );
  useEffect(() => {
    // Retain the deadline across an offline reload, never the authorization.
    const deadline = sessionStorage.getItem(expiryKey);
    if (deadline && session !== null) return enforceExpiry(Number(deadline), forget);
  }, [session, forget]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const channel = partitionChannel();
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data.all) sessionStorage.removeItem('activity-graph-session');
        if (data.all || session?.startsWith(data.tenantId + ':')) forget();
      };
    async function restore() {
      if (session && !(Number(sessionStorage.getItem(expiryKey)) > Date.now())) return forget();
      clearTimeout(timer);
      const attempt = ++generation.current;
      try {
        const result = await client.session();
        if (attempt !== generation.current) return;
        signedIn(result);
        if (result.allow_secret) timer = setTimeout(restore, 15000);
      } catch (error) {
        if (attempt !== generation.current) return;
        if (denied(error)) {
          forget();
          return;
        }
        timer = setTimeout(restore, 1000);
      }
    }
    if (session === null) return () => channel?.close();
    if (session) timer = setTimeout(restore, 15000);
    else void restore();
    window.addEventListener('online', restore);
    return () => {
      generation.current++;
      channel?.close();
      clearTimeout(timer);
      window.removeEventListener('online', restore);
    };
  }, [session, forget, signedIn]);
  if (!session)
    return (
      <section>
        <h1>Live text</h1>
        <form
          className="actions"
          onSubmit={async (event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            try {
              signedIn(await client.login(String(data.get('code')), { allowSecret: true }));
            } catch {
              setError('Sign-in failed.');
            }
          }}
        >
          <label>
            Owner code <input required type="password" name="code" autoComplete="current-password" />
          </label>
          <label>
            <input type="checkbox" required /> Allow secret text in live editors
          </label>
          <button>Sign in</button>
        </form>
        {error && <p role="alert">{error}</p>}
      </section>
    );
  return (
    <>
      <header>
        <h1>Live text</h1>
        <button
          aria-pressed={mask}
          onClick={() => {
            if (!mask && !streamerMode(sessionStorage, 'enable')) {
              setError('Wait for pending edits to sync before enabling Streamer Mode.');
              return;
            }
            setError('');
            sessionStorage.setItem(modeKey, mask ? '0' : '1');
            void discardIndex().catch(() => setError('Unable to clear offline search.'));
            setMask(!mask);
          }}
        >
          Streamer Mode
        </button>
        <button
          onClick={async () => {
            try {
              await client.logout();
              forget('logout');
            } catch (error) {
              if (denied(error)) forget('logout');
              else setError('Could not sign out. Check your connection and try again.');
            }
          }}
        >
          Sign out
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      <Journal key={session + mask} session={session} mask={mask} revoke={forget} isOffline={isOffline} publicSelection={publicSelection} />
    </>
  );
}
