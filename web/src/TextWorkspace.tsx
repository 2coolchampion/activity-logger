import { useCallback, useEffect, useRef, useState } from 'react';
import { loroEngine } from '@activity-logger/text-stream';
import { filterText, selectionPreview, visibleRecords } from '@activity-logger/core/secret-redaction';
import type { SyncSnapshot, TextProjection } from '@activity-logger/core';
import { bindStream, type EditorInfo } from './prosemirror-text-stream';
import { clearAllReplicas, clearTextQueues, partitionChannel } from './sync/replica-db';
import { createWebActions } from './v2-actions';

const client = createWebActions({ baseUrl: location.origin, fetch: window.fetch.bind(window) });
const selectedKey = 'text-selection';
const modeKey = 'text-streamer';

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

type Access = { session: string; revoke: () => void };
function Editor({ id, view, session, revoke }: Access & { id: string; view: string }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof bindStream> | null>(null);
  const [info, setInfo] = useState<EditorInfo>({ anchor: 0, head: 0, text: '', queued: 0 });
  const [revision, setRevision] = useState<number>();
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');
  const [projection, setProjection] = useState<TextProjection>();
  const key = [session, id, view].join(':');

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let socket: WebSocket;
    // Keep unacknowledged Loro updates in causal order across a tab reload.
    // Their content hash is the same operation ID on every transmission.
    const queue: number[][] = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    function persist() {
      setPending(queue.length);
      if (queue.length) sessionStorage.setItem(key, JSON.stringify(queue));
      else sessionStorage.removeItem(key);
    }
    function send() {
      if (navigator.onLine && queue.length && socket.readyState === WebSocket.OPEN)
        socket.send(Uint8Array.from(queue[0]));
    }
    function connect() {
      socket = new WebSocket('/v2/text/' + id + '/ws');
      socket.binaryType = 'arraybuffer';
      let initial = true;
      socket.onmessage = ({ data }) => {
        if (disposed) return;
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (message.ack) {
            queue.shift();
            persist();
            send();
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
              if (queue.length === 1) send();
            },
            setInfo,
          );
        } else editor.current.receive(snapshot);
        if (initial) {
          initial = false;
          persist();
          send();
        }
      };
      socket.onclose = (event) => {
        if (disposed) return;
        setRevision(undefined);
        if (event.code === 1008) {
          revoke();
        } else if (event.code === 1009) {
          setError(
            'Update exceeds 512 KiB. Sync paused for this view. Copy your pending edits before signing out.',
          );
        } else timer = setTimeout(connect, 1000);
      };
    }
    const offline = () => socket.close();
    window.addEventListener('offline', offline);
    connect();
    return () => {
      disposed = true;
      window.removeEventListener('offline', offline);
      clearTimeout(timer);
      socket.close();
      editor.current?.destroy();
      editor.current = null;
    };
  }, [key, id, revoke]);
  useEffect(() => {
    let active = true;
    setProjection(undefined);
    if (revision)
      void client
        .invoke('text_read', { entity_id: id })
        .then((row) => {
          if (active && row.revision === revision) setProjection(row);
        })
        .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [id, revision]);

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
          {revision === undefined ? 'Connecting…' : 'Revision ' + revision} · {pending} pending
        </span>
      </footer>
      {error && <p role="alert">{error}</p>}
      {projection && <Preview projection={projection} mask={false} />}
    </section>
  );
}

function Journal({ session, mask, revoke }: Access & { mask: boolean }) {
  const [snapshot, setSnapshot] = useState<SyncSnapshot>();
  const [id, select] = useState(sessionStorage.getItem(selectedKey) ?? '');
  const [error, setError] = useState('');
  const [generation, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await fetch('/v2/sync?streamer_mode=' + (mask ? '1' : '0'));
        if (active && (response.status === 401 || response.status === 403)) return revoke();
        if (!response.ok) throw Error();
        const result = await response.json();
        if (active) {
          setSnapshot(result.snapshot);
          setError('');
        }
      } catch {
        if (active) {
          setSnapshot(undefined);
          setError('Projection unavailable.');
          timer = setTimeout(load, 1000);
          return;
        }
      }
      if (active && (mask || !navigator.onLine)) timer = setTimeout(load, 2000);
    }
    const retry = () => {
      clearTimeout(timer);
      void load();
    };
    window.addEventListener('online', retry);
    void load();
    return () => {
      window.removeEventListener('online', retry);
      active = false;
      clearTimeout(timer);
    };
  }, [generation, mask, revoke]);

  function choose(value: string) {
    sessionStorage.setItem(selectedKey, value);
    select(value);
  }
  const entities = visibleRecords(snapshot?.entities ?? [], mask);
  const current = entities.find((e) => e.entity_id === id);
  const stream = snapshot?.textStreams?.find((s) => s.entity_id === id);
  return (
    <>
      <div className="actions">
        {!mask && (
          <button
            onClick={async () => {
              try {
                const created = await client.invoke('entity_create', { operation_id: crypto.randomUUID() });
                choose(created.entity_id);
                refresh((n) => n + 1);
              } catch {
                setError('Could not create entity.');
              }
            }}
          >
            Create entity
          </button>
        )}
        <select aria-label="Entity" value={current ? id : ''} onChange={(e) => choose(e.target.value)}>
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
                <Editor key={id + view} id={id} view={view} session={session} revoke={revoke} />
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
  const [mask, setMask] = useState(sessionStorage.getItem(modeKey) === '1');
  const generation = useRef(0);
  const forget = useCallback(() => {
    generation.current++;
    clearTextQueues(sessionStorage);
    sessionStorage.removeItem('activity-graph-session');
    setSession(null);
    setError('Access ended. Sign in again.');
  }, []);
  const revoke = useCallback(() => {
    forget();
    void clearAllReplicas().catch(() => setError('Access ended. Could not clear offline storage.'));
  }, [forget]);
  const signedIn = useCallback(
    (result: { tenant_id: string; expires_at: string; allow_secret: boolean }) => {
      if (!result.allow_secret) return revoke();
      generation.current++;
      setSession(result.tenant_id + ':' + result.expires_at);
      setError('');
    },
    [revoke],
  );
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const channel = partitionChannel();
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data.all || session?.startsWith(data.tenantId + ':')) forget();
      };
    async function restore() {
      clearTimeout(timer);
      const attempt = ++generation.current;
      try {
        const result = await client.session();
        if (attempt !== generation.current) return;
        signedIn(result);
        if (result.allow_secret) timer = setTimeout(restore, 15000);
      } catch (error) {
        if (attempt !== generation.current) return;
        if (error instanceof Error && 'status' in error && (error.status === 401 || error.status === 403)) {
          revoke();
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
  }, [session, forget, revoke, signedIn]);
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
            sessionStorage.setItem(modeKey, mask ? '0' : '1');
            setMask(!mask);
          }}
        >
          Streamer Mode
        </button>
        <button
          onClick={async () => {
            try {
              await client.logout();
              revoke();
            } catch (error) {
              if (
                error instanceof Error &&
                'status' in error &&
                (error.status === 401 || error.status === 403)
              )
                revoke();
              else setError('Could not sign out. Check your connection and try again.');
            }
          }}
        >
          Sign out
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      <Journal key={session + mask} session={session} mask={mask} revoke={revoke} />
    </>
  );
}
