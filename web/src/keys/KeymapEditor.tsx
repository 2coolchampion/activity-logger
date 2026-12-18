import { componentRef } from '../learn/registry';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  actionCatalog, eventChord, lookupAction, prefixTimeoutMs, verifyWorkspaceRecord,
  type Diagnostic, type KeyBinding, type KeymapConfig,
} from '@activity-logger/core/workspace';
import type { Library } from '../library/LibraryGate';
import { activeMap, publishMap, removeDuplicate, WorkspaceConflict } from '../workspace/documents';
import { defaults, keymap } from '../workspace/defaults';
import { Keycaps } from './WhichKey';

type Props = { library: Library; close: () => void };

function useCloseIfMounted(close: Props['close']) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return () => { if (mounted.current) close(); };
}

export function EnableWorkspace({ library, close: onClose }: Props) {
  const close = useCloseIfMounted(onClose);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function enable() {
    setBusy(true);
    try {
      await library.enableWorkspace(library.workspace!.partition);
      close();
    } catch (e) {
      setError(e instanceof WorkspaceConflict
        ? 'Check incompatible schemas, duplicate profiles or verifier links before retrying.'
        : 'Could not enable sync. Check owner permissions and connection, then retry.');
      setBusy(false);
    }
  }
  return <>
    <p>Create missing workspace schemas, their verifiers, the default keymap and missing lesson and component documents in this journal?
      Device drafts stay local until you publish them.</p>
    {error && <p role="alert">{error}</p>}
    <button className="primary" disabled={busy} onClick={enable}>{busy ? 'Enabling…' : 'Enable sync'}</button>
  </>;
}

function DuplicateRepair({ library, close }: Props) {
  const workspace = library.workspace!;
  const duplicates = workspace.duplicates!;
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  async function remove() {
    setBusy(true);
    try {
      await removeDuplicate(library.workspaceClient(workspace.partition), workspace, selected);
      await library.reloadWorkspace();
      close();
    } catch {
      report('Could not remove this Trait. Refresh and check its revision and dependent links.');
      setBusy(false);
    }
  }
  return <div>
    <label>Duplicate {duplicates.kind} for {duplicates.target}
      <select value={selected} disabled={busy} onChange={e => select(e.target.value)}>
        <option value="">Choose a Trait to remove</option>
        {duplicates.choices.map(row => <option key={row.entity_id} value={row.entity_id}>
          Revision {row.revision} · {row.entity_id}
        </option>)}
      </select>
    </label>
    {selected && <p>Permanently remove this Trait from the synced journal? Its Entity will remain.
      <button disabled={busy} onClick={remove}>Confirm removal</button></p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

const editable = actionCatalog.filter(a => !a.reserved);
const categories = ['All', ...new Set(editable.map(a => a.category))];

function Recorder({ label, keys, change }: { label: string; keys: string[]; change: (keys: string[]) => void }) {
  const [recording, record] = useState<string[]>();
  useEffect(() => {
    if (!recording?.length) return;
    const timeout = setTimeout(() => record(undefined), prefixTimeoutMs);
    return () => clearTimeout(timeout);
  }, [recording]);
  return <button className="recorder" aria-label={'Record ' + label} aria-pressed={!!recording}
    onClick={e => { e.currentTarget.focus(); record(recording ? undefined : []); }}
    onBlur={() => record(undefined)}
    onKeyDown={e => {
      if (!recording || e.key === 'Tab') return;
      e.stopPropagation();
      const chord = eventChord(e.nativeEvent);
      if (!chord || e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (chord === 'Escape') return record(undefined);
      if (e.repeat) return;
      const next = [...recording, chord];
      change(next);
      record(next.length === 2 ? undefined : next);
    }}>
    {recording && !recording.length ? 'Press keys…' : keys.length ? <Keycaps keys={keys} /> : 'Record'}
    {!!recording?.length && ' …'}
  </button>;
}

function describe(row?: KeyBinding) {
  return row ? row.keys.join(' ') + (row.when ? ' if ' + row.when : '') : 'Unbound';
}

function Comparison({ local, remote }: { local: KeymapConfig; remote: KeymapConfig }) {
  const ids = new Set([...local.bindings, ...remote.bindings].map(b => b.id));
  return <div className="key-compare">
    <strong>Device → Synced</strong>
    {Array.from(ids, id => {
      const a = local.bindings.find(row => row.id === id);
      const b = remote.bindings.find(row => row.id === id);
      if (a?.action === b?.action && describe(a) === describe(b)) return null;
      return <div key={id}>{a?.action ?? b?.action} · {describe(a)} → {b?.action} {describe(b)}</div>;
    })}
  </div>;
}

export function KeymapEditor({ library, close: onClose }: Props) {
  const close = useCloseIfMounted(onClose);
  const { draft, online } = library;
  const workspace = library.workspace!;
  const { partition, status } = workspace;
  const { ref, spec, config: remote } = activeMap(workspace);
  const [config, setConfig] = useState(draft?.config ?? remote);
  const [base, setBase] = useState({ revision: draft?.base ?? ref?.revision ?? 0,
    entity: draft ? draft.entity : ref?.entity_id });
  const [category, setCategory] = useState('All');
  const [filter, setFilter] = useState('');
  const [server, diagnostics] = useState<Diagnostic[]>([]);
  const [error, report] = useState('');
  const [busy, setBusy] = useState(false);
  const [compare, setCompare] = useState(false);
  const [conflict, setConflict] = useState(false);
  const operation = useRef<string | undefined>(undefined);
  const local = useMemo(() => verifyWorkspaceRecord(keymap, config, spec), [config, spec]);
  const errors = [...local.diagnostics, ...server];
  const synced = online && !!ref && library.actions.includes('workspace_validate');
  const stale = synced && (conflict || base.revision !== ref.revision || base.entity !== ref.entity_id);
  const bindings = config.bindings;
  const unbound = editable.filter(action => !bindings.some(row => row.action === action.id))
    .map(({ id }) => ({ id, action: id, keys: [], when: '' }));
  const rows = [...bindings, ...unbound];

  function update(bindings: KeyBinding[]) {
    setConfig({ ...config, bindings });
    diagnostics([]);
    report('');
    operation.current = undefined;
  }
  function change(index: number, row?: KeyBinding) {
    const next = bindings.slice();
    if (!row) next.splice(index, 1);
    else if (index < next.length) next[index] = row;
    else next.push(next.some(b => b.id === row.id) ? { ...row, id: 'key.' + crypto.randomUUID() } : row);
    update(next);
  }
  async function save() {
    if (errors.length || busy || stale) return;
    setBusy(true);
    report('');
    try {
      if (synced) {
        const issues = await publishMap(library.workspaceClient(partition), ref, config,
          operation.current ??= crypto.randomUUID());
        if (issues.length) return diagnostics(issues);
        if (draft) await library.saveDraft(partition);
        await library.reloadWorkspace();
      } else {
        await library.saveDraft(partition, { partition, pending: true, config, base: base.revision,
          entity: base.entity });
      }
      close();
    } catch (e) {
      if (e instanceof WorkspaceConflict) {
        setConflict(true);
        setCompare(true);
        await library.reloadWorkspace();
      } else report('Save failed. Your changes are still here. Check access and retry.');
    } finally { setBusy(false); }
  }
  function jump(path: string) {
    setCategory('All');
    setFilter('');
    const index = path.match(/^bindings\[(\d+)\]/)?.[1];
    requestAnimationFrame(() => document.getElementById('binding-' + index)?.focus());
  }
  const source = draft ? draft.memoryOnly ? 'Memory only' : 'Device' : ref ? 'Synced' : 'Default';
  return <div ref={componentRef('keys.editor', el => el.querySelector('.recorder[aria-pressed=true]') ? 'recording' :
    stale || errors.length ? 'conflict' : 'ready')} className="key-editor">
    <input data-initial="" aria-label="Filter shortcuts" placeholder="Search actions, keys or conditions"
      value={filter} onChange={e => setFilter(e.target.value)} />
    <div className="key-tabs">
      <span style={{ width: 100 / categories.length + '%', transform: 'translateX(' + categories.indexOf(category) * 100 + '%)' }} />
      {categories.map(name => <button key={name} aria-pressed={category === name}
        onClick={() => setCategory(name)}>{name}</button>)}
    </div>
    <small>{online ? status === 'ready' ? 'Synced · revision ' + ref?.revision : 'Workspace ' + status : 'Offline'}
      {draft && ' · ' + source + ' draft pending'} · Record one or two strokes. Esc always dismisses.</small>
    {workspace.diagnostics.length > 0 && <div role="alert">Using defaults. Repair the synced map or its verifier.
      {workspace.diagnostics.map((d, i) => <div key={i}>{d.path} · {d.code} · {d.message}</div>)}</div>}
    {online && workspace.duplicates && <DuplicateRepair key={JSON.stringify(workspace.duplicates)}
      library={library} close={close} />}
    {stale && <div role="alert">Conflict · The synced version changed. Compare before reapplying.</div>}
    {synced && (draft || stale || compare) && <div className="actions">
      <button onClick={() => setCompare(!compare)}>{compare ? 'Hide comparison' : 'Compare'}</button>
      <button disabled={busy} onClick={async () => {
        try {
          if (draft) await library.saveDraft(partition);
          close();
        } catch { report('Could not clear the device draft. Refresh and retry.'); }
      }}>Use synced version</button>
      {compare && stale && <button disabled={busy || (conflict && base.revision === ref.revision)} onClick={() => {
        setBase({ revision: ref.revision, entity: ref.entity_id });
        setConflict(false);
        operation.current = undefined;
      }}>Reapply my changes</button>}
    </div>}
    {conflict && ref?.revision === base.revision &&
      <button disabled={busy} onClick={library.reloadWorkspace}>Reload synced version</button>}
    {compare && <Comparison local={config} remote={remote} />}
    <div className="key-row key-labels"><span>Action</span><span>Keys</span><span>When</span><span>Source</span></div>
    <fieldset className="key-rows" disabled={busy}>
      {rows.map((row, i) => {
        const action = lookupAction(row.action);
        const label = action?.label ?? row.action;
        const original = defaults.bindings.find(b => b.action === row.action);
        const path = 'bindings[' + i + ']';
        const issues = errors.filter(d => d.path.startsWith(path) || d.relatedPath?.startsWith(path));
        if ((category !== 'All' && action?.category !== category) ||
            ![label, row.action, row.when, ...row.keys].join(' ').toLowerCase().includes(filter.trim().toLowerCase())) return null;
        const bound = i < bindings.length;
        return <div className="key-row" key={row.action + row.id} id={'binding-' + i} tabIndex={-1}>
          <span>{label}<small>{row.action}</small></span>
          <Recorder label={label} keys={row.keys} change={keys => change(i, { ...row, keys })} />
          <input aria-label={'When ' + label} spellCheck={false} disabled={!bound} placeholder={action?.guard || 'Always'}
            value={row.when} aria-invalid={issues.some(d => d.path.endsWith('.when'))}
            onChange={e => change(i, { ...row, when: e.target.value })} />
          <small>{!bound ? '—' : describe(row) === describe(original) ? 'Default' :
            describe(row) === describe((draft?.config ?? remote).bindings.find(b => b.id === row.id)) ? source : 'Edited'}</small>
          <button disabled={!bound && !original} aria-label={'Reset ' + label} onClick={() => change(i, original && { ...original, id: row.id })}>Reset</button>
          {issues.map((d, j) => {
            const related = d.path.startsWith(path) ? d.relatedPath : d.path;
            return <div role="alert" key={j}>{d.code} · {d.message}
              {related && <button onClick={() => jump(related)}>Go to {related}</button>}</div>;
          })}
        </div>;
      })}
    </fieldset>
    {error && <div role="alert">{error}</div>}
    <footer>
      <button disabled={busy} onClick={() => { update(defaults.bindings); setFilter(''); setCategory('All'); }}>Reset all</button>
      {!!errors.length && <button onClick={() => jump(errors[0].path)}>{errors.length} issues · {errors[0].code}</button>}
      <button disabled={busy || !!errors.length || stale} className="primary" onClick={save}>
        {busy ? 'Saving…' : synced ? draft ? 'Publish' : 'Save' : 'Save on this device'}
      </button>
    </footer>
  </div>;
}
