import { useEffect, useRef, useState } from 'react';
import { recordKey, type SyncReplicaState, type SyncTrait } from '@activity-logger/core/sync';
import { createWebActions } from './v2-actions';
import { clearTextQueues, openReplica, loadReplica } from './sync/replica-db';
import { createSyncEngine, sessionExpired } from './sync/sync-engine';

const partitionKey = 'activity-graph-session';
function display(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
type Engine = ReturnType<typeof createSyncEngine>;

function TraitEditor({ trait, engine, pending }: { trait: SyncTrait; engine: Engine; pending: boolean }) {
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState('');
  const [base, setBase] = useState(trait.revision);
  const value = display(trait.data) ?? '';
  function save() {
    if (draft === undefined) return;
    try {
      const data = typeof trait.data === 'string' ? draft : JSON.parse(draft);
      void engine
        .edit({
          operationId: crypto.randomUUID(),
          action: 'trait_put',
          baseRevision: base,
          input: { entity_id: trait.entity_id, trait_name: trait.trait_name, scope: trait.scope, data },
        })
        .then(() => setDraft(undefined))
        .catch(() => setError('Unable to store the edit.'));
    } catch {
      setError('Enter valid JSON.');
    }
  }
  return (
    <div className="trait">
      <label>
        {trait.trait_name} · {trait.scope}
        <textarea
          value={draft ?? value}
          disabled={pending}
          onChange={(e) => {
            if (draft === undefined) setBase(trait.revision);
            setDraft(e.target.value);
            setError('');
          }}
        />
      </label>
      <div className="actions">
        <button disabled={pending || draft === undefined} onClick={save}>
          Save trait
        </button>
        <small>{pending ? 'Pending edit' : 'Revision ' + trait.revision}</small>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
export default function SyncWorkspace() {
  const [state, setState] = useState<SyncReplicaState>();
  const [status, setStatus] = useState('Opening…');
  const [error, setError] = useState('');
  const engine = useRef<Engine | null>(null);
  useEffect(() => {
    let disposed = false;
    let database: IDBDatabase | undefined;
    async function start() {
      const db = await openReplica();
      if (disposed) {
        db.close();
        return;
      }
      database = db;
      const key = sessionStorage.getItem(partitionKey);
      const [tenant, policy] = key ? JSON.parse(key) : [];
      const cached = tenant ? await loadReplica(db, tenant, policy) : undefined;
      if (disposed) return;
      engine.current = createSyncEngine(db, cached, (next, label) => {
        if (next)
          sessionStorage.setItem(partitionKey, JSON.stringify([next.tenantId, next.policyFingerprint]));
        else {
          sessionStorage.removeItem(partitionKey);
          if (label === 'Sign in' || label === sessionExpired) clearTextQueues(sessionStorage);
        }
        setState(next);
        setStatus(label);
      });
      await engine.current.start();
    }
    void start().catch(() => setError('Local storage is unavailable.'));
    return () => {
      disposed = true;
      engine.current?.stop();
      database?.close();
    };
  }, []);
  const sync = engine.current;
  async function run(task: Promise<unknown>) {
    setError('');
    try {
      await task;
    } catch {
      setError('Request failed. Check your connection and try again.');
    }
  }
  if (!state || !sync)
    return (
      <section>
        <h1>Graph workspace</h1>
        {status === sessionExpired && <p role="status">{status}</p>}
        <form
          className="actions"
          onSubmit={(event) => {
            event.preventDefault();
            const code = String(new FormData(event.currentTarget).get('code'));
            void run(
              createWebActions({ baseUrl: location.origin, fetch: window.fetch.bind(window) })
                .login(code)
                .then(() => sync?.wake()),
            );
          }}
        >
          <label>
            Owner code <input name="code" type="password" required autoComplete="current-password" />
          </label>
          <button disabled={!sync || (status !== 'Sign in' && status !== sessionExpired)}>Sign in</button>
        </form>
        {error && <p role="alert">{error}</p>}
      </section>
    );
  const { snapshot, conflicts } = state;
  const outbox = state.outbox.filter((item) => item.status !== 'rejected');
  const rejected = state.outbox.filter((item) => item.status === 'rejected');
  return (
    <>
      <header>
        <h1>Graph workspace</h1>
        <span role="status">
          {status} · Cursor {state.cursor} · {outbox.length} pending
        </span>
      </header>
      <div className="actions">
        <button
          onClick={() =>
            run(sync.edit({ action: 'entity_create', operationId: crypto.randomUUID(), input: {} }))
          }
        >
          Create entity
        </button>
        <button onClick={() => run(sync.wake())}>Sync now</button>
        <button onClick={() => {
          if ((!state.outbox.length && !conflicts.length) ||
            window.confirm('Signing out deletes pending edits and conflicts on this device. Sign out?'))
            void run(sync.logout().then(() => clearTextQueues(sessionStorage)));
        }}>
          Sign out
        </button>
        {!snapshot.schemas.length && (
          <button
            onClick={() =>
              run(
                sync.edit({
                  action: 'schema_apply',
                  baseRevision: 0,
                  operationId: crypto.randomUUID(),
                  input: { trait_name: '#summary', schema: { type: 'string' } },
                }),
              )
            }
          >
            Create #summary schema
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {rejected.map((item) => (
        <section key={item.operationId} className="conflict">
          <h2>Rejected edit · {String(item.input.trait_name ?? item.action)}</h2>
          <p role="alert">{item.error}</p>
          <pre>{display(item.input.data ?? item.input)}</pre>
          <button onClick={() => run(sync.discardRejected(item.operationId))}>Discard rejected edit</button>
        </section>
      ))}
      {conflicts.map(({ local, serverSnapshot, currentRevision }) => (
        <section key={local.operationId} className="conflict">
          <h2>Conflict recovery · {String(local.input.trait_name)}</h2>
          <div className="views">
            <div>
              Server version {serverSnapshot && '· revision ' + currentRevision}
              <pre>{serverSnapshot ? display(local.action === 'schema_apply' ? serverSnapshot.schema : serverSnapshot.data) : 'No server version available'}</pre>
            </div>
            <div>
              My pending version<pre>{display(local.action === 'schema_apply' ? local.input.schema : local.input.data)}</pre>
            </div>
          </div>
          <div className="actions">
            <button onClick={() => run(sync.keepServer(local.operationId))}>
              {serverSnapshot ? 'Keep server version' : 'Discard local edit'}
            </button>
            <button onClick={() => run(sync.applyLocalOnLatest(local.operationId))}>
              Save my version on latest revision
            </button>
          </div>
        </section>
      ))}
      <div className="views">
        {snapshot.entities.map(({ entity_id: id }) => {
          const traits = snapshot.traits.filter((t) => t.entity_id === id);
          for (const schema of snapshot.schemas) {
            if (schema.sync_policy === 'eager' && !traits.some((t) => t.trait_name === schema.trait_name)) {
              traits.push({
                entity_id: id,
                trait_name: schema.trait_name,
                scope: 'global',
                revision: 0,
                sync_policy: 'eager',
                data: (schema.schema as { type?: string }).type === 'string' ? '' : {},
              });
            }
          }
          return (
            <section key={id}>
              <h2>Entity</h2>
              <small>{id}</small>
              {traits.map((t) => {
                const key = recordKey(t);
                const item = outbox.find((i) => recordKey(i.input) === key);
                if (t.sync_policy === 'lazy' && !('data' in t))
                  return (
                    <div className="actions" key={key}>
                      <button onClick={() => run(sync.loadLazy(id, t.trait_name))}>
                        Load {t.trait_name}
                      </button>
                    </div>
                  );
                return (
                  <TraitEditor
                    key={key}
                    trait={item ? { ...t, data: item.input.data } : t}
                    engine={sync}
                    pending={!!item || conflicts.some((c) => c.recordKey === key)}
                  />
                );
              })}
            </section>
          );
        })}
      </div>
    </>
  );
}
