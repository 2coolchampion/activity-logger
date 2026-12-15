import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { enforceExpiry } from '../text-access';
import type { Library } from './LibraryGate';
import type { Client } from './client';

function preview(client: Client, playbook_id: string, scope: string, quota: number) {
  return client.invoke('playbook_preview', { playbook_id, scope, quota });
}
type Preview = Awaited<ReturnType<typeof preview>>;

function Slots({ view }: { view: Preview['before'] }) {
  return <div>{view.slots.map(slot => <p key={slot.slot_key}>
    <strong>{slot.slot_key}</strong> · {slot.name ?? slot.status}
    {slot.instructions && <span className="protected">{slot.instructions}</span>}
    {slot.detail && <small>{slot.detail}</small>}
  </p>)}</div>;
}

function Fact({ fact, stale }: { fact: Preview['fact']; stale: boolean }) {
  if (!fact) return <p>No verified quota yet.</p>;
  return <p>Quota {fact.quota} · {stale ? 'Stale' : 'Verified'}<br />
    Sensor {fact.source_sensor_id}<br />
    Verified at {new Date(fact.verified_at).toLocaleString()}<br />
    Stale after {new Date(fact.stale_after).toLocaleString()}</p>;
}

export function Runner({ library }: { library: Library }) {
  const { client, actions } = library;
  const [book, setBook] = useState('');
  const [scope, setScope] = useState('global');
  const [quota, setQuota] = useState('0');
  const [result, setResult] = useState<Preview>();
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const generation = useRef(0);
  const expires = Date.parse(result?.fact?.stale_after ?? '');
  const [expiredAt, setExpiredAt] = useState<number>();
  const stale = !result?.fact || result.fact.stale || expiredAt === expires || expires <= Date.now();
  useEffect(() => {
    if (Number.isFinite(expires)) return enforceExpiry(expires, () => setExpiredAt(expires));
  }, [expires]);
  // Sync can precede the write receipt. Retain the entered Playbook and
  // scope, withdraw the old View and ignore late reads.
  useLayoutEffect(() => {
    if (library.refreshing) reset();
    return () => { generation.current++; };
  }, [library.refreshing]);
  const allowed = (action: string) => actions.includes(action);
  function reset() {
    setResult(undefined);
    setMessage('');
  }
  async function run(action: string, task: () => Promise<void>) {
    if (busy || !library.online || !allowed(action)) return;
    setBusy(action);
    setMessage('');
    try { await task(); }
    catch {
      setResult(undefined);
      setMessage('Unable to verify the result. Check access, preview again and inspect run history before retrying.');
    } finally { setBusy(''); }
  }
  async function load() {
    const version = generation.current;
    const next = await preview(client, book.trim(), scope.trim(), Number(quota));
    if (version === generation.current) setResult(next);
  }
  function execute(action: 'sensor_refresh' | 'playbook_deploy', current: Preview) {
    void run(action, async () => {
      const version = generation.current;
      const receipt = await client.invoke(action, {
        operation_id: crypto.randomUUID(), playbook_id: book.trim(), scope: scope.trim(),
        base_revision: current.revision, source_revision: current.source_revision,
      });
      if (version !== generation.current) return;
      setMessage('Run ' + receipt.run_id + ' · ' + receipt.status);
      await load();
    });
  }
  const lastRun = result?.last_run;
  if (!library.online) return <p>Checking access…</p>;
  return <div className="library-form">
    <fieldset disabled={!!busy} onChange={reset}>
      <label>Scope<input value={scope} onChange={e => setScope(e.target.value)} /></label>
      {allowed('playbook_define') && <details><summary>Create runner Playbook</summary>
        <form onSubmit={e => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const id = (name: string) => String(fields.get(name)).trim();
          void run('playbook_define', async () => {
            const created = await client.invoke('playbook_define', {
              operation_id: crypto.randomUUID(), scope: scope.trim(), sensor_id: id('Sensor'),
              policy_id: id('Policy'), view_id: id('View'),
            });
            reset();
            setBook(created.playbook_id);
            setMessage('Created. Preview the Playbook below.');
          });
        }}>
          {['Sensor', 'Policy', 'View'].map(name =>
            <label key={name}>{name} ID<input name={name} required /></label>)}
          <button>Create and bind inbox</button>
        </form>
      </details>}
      <form onSubmit={e => {
        e.preventDefault();
        void run('playbook_preview', load);
      }}>
        <label>Playbook ID<input required value={book} onChange={e => setBook(e.target.value)} /></label>
        <label>Hypothetical quota<input required type="number" min="0" step="any" value={quota}
          onChange={e => setQuota(e.target.value)} /></label>
        <button>Shadow preview</button>
      </form>
      {result && <>
        <p>Revision {result.revision} · {result.health}</p>
        <Fact fact={result.fact} stale={stale} />
        <div className="runner-views">
          <div><strong>Current</strong><Slots view={result.before} /></div>
          <div><strong>Hypothetical</strong><Slots view={result.after} /></div>
        </div>
        <div className="actions">
          {allowed('sensor_refresh') && <button disabled={result.health === 'pending'}
            onClick={() => execute('sensor_refresh', result)}>Refresh Sensor</button>}
          {allowed('playbook_deploy') && <button disabled={result.health === 'pending' || stale}
            onClick={() => execute('playbook_deploy', result)}>Deploy current View to inbox</button>}
          {lastRun && allowed('playbook_history') && <button onClick={() => void run('playbook_history', async () => {
            const version = generation.current;
            const trace = await client.invoke('playbook_history', { run_id: lastRun });
            if (version !== generation.current) return;
            const steps = trace.steps.map(s => s.result + ' → ' + s.to);
            setMessage([trace.diagnostic ?? (trace.valid ? 'Verified' : 'Unverified'), ...steps].join(' · '));
          })}>Check last run</button>}
        </div>
      </>}
    </fieldset>
    <p role="status">{busy ? busy === 'sensor_refresh' ? 'Refreshing Sensor…' : 'Checking…' : message}</p>
  </div>;
}
