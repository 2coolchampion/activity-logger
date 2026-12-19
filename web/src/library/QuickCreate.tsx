import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState } from 'react';
import { ActionConflictError } from '@activity-logger/core';
import { prepareDocument, verifierFor, type DocumentKind } from '../goals/writes';
import type { Library } from './LibraryGate';
import { failure } from './client';
import { uploadMime } from './upload';
import { lookupRevisions, prepareSource, type Revisions } from './prepareSource';

const required: Record<string, string[]> = {
  text: ['import_text'], conversation: ['import_chat'], media: ['media_stage', 'media_finalize'],
  existing: ['entity_get', 'text_read', 'enrichment_retry'],
};

function validate(files: File[]) {
  if (files.length !== 1) return 'Choose a single file.';
  if (!uploadMime(files[0])) return 'Choose a PNG, JPEG, WebP, AVIF or still JXL up to 20 MB, or M4A up to 32 MiB.';
  return '';
}

type Props = {
  library: Library; files?: File[]; done: (id: string, kind?: DocumentKind) => void;
  member?: boolean; initialKind?: DocumentKind;
};

export function QuickCreate(props: Props) {
  const { library, done, member } = props;
  const [kind, choose] = useState<DocumentKind | undefined>(props.initialKind);
  const [title, setTitle] = useState('');
  const [busy, saving] = useState(false);
  const [error, report] = useState('');
  const pending = useRef<ReturnType<typeof prepareDocument>>(undefined);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const verifier = kind && verifierFor(library.workspace, kind);
  const label = kind === '#goal' ? 'Goal' : 'Condition';
  const available = library.online && library.actions.includes('entity_create');
  return <>
    {(kind || (available && verifierFor(library.workspace, '#goal'))) && <div className="actions create-kinds">
      {([undefined, '#goal', '#condition'] as const).map(value =>
        <button key={value ?? 'text'} disabled={busy} aria-pressed={kind === value} onClick={() => {
          choose(value); setTitle(''); report(''); pending.current = undefined;
        }}>{value === '#goal' ? 'Goal' : value ? 'Condition' : 'Text Note'}</button>)}
    </div>}
    {!kind ? <SourceForm {...props} /> : <form ref={componentRef('goal.dialog')} className="library-form" onSubmit={async e => {
      e.preventDefault();
      if (!available || !verifier || !library.workspace || busy || !title.trim()) return;
      saving(true);
      try {
        pending.current ??= prepareDocument(kind, title.trim(), verifier);
        const receipt = await pending.current(library.workspaceClient(library.workspace.partition));
        if (mounted.current) done(receipt.entity_id, kind);
        await library.reloadWorkspace();
      } catch {
        report('Could not save. Check the title, permissions and connection before retrying.');
      } finally { saving(false); }
    }}>
      <label>{label} title<input autoFocus data-initial="" required disabled={busy} value={title}
        maxLength={kind === '#goal' ? 120 : 240} onChange={e => {
          setTitle(e.target.value); report(''); pending.current = undefined;
        }} /></label>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={!verifier || !available || !title.trim() || busy}>
        {busy ? 'Saving…' : 'Create ' + label + (member ? ' and add' : '')}</button>
    </form>}
  </>;
}

function SourceForm({ library, files = [], done, member }: Props) {
  const [file, setFile] = useState(() => validate(files) ? undefined : files[0]);
  const [kind, setKind] = useState(file ? 'media' : 'text');
  const [body, setBody] = useState('');
  const [name, setName] = useState('');
  const [version, setVersion] = useState('1');
  const [captured, setCaptured] = useState('');
  const [confirmed, confirm] = useState<number>();
  const [compare, setCompare] = useState(false);
  const [reviewed, setReviewed] = useState<Revisions>();
  const [busy, setBusy] = useState(false);
  const [fileError, setFileError] = useState(() => files.length ? validate(files) : '');
  const [message, setMessage] = useState('');
  const [defaults] = useState(() => ({ id: 'quick-' + crypto.randomUUID(), time: new Date().toISOString() }));
  const pending = useRef<ReturnType<typeof prepareSource> | undefined>(undefined);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const request = useRef<AbortController | null>(null);
  const lookup = kind === 'existing';
  const existing = lookup ? undefined : library.items.find(item => item.source_id === name && !['turn', 'idea'].includes(item.kind));
  const permitted = library.online && !library.refreshing && required[kind].every(key => library.actions.includes(key));
  useLayoutEffect(() => () => request.current?.abort(), [permitted]);
  const valid = lookup ? !!name : !!version && (kind === 'media' ? !!file : !!body && (kind !== 'text' || body.length <= 131072));
  const canSave = !fileError && permitted && valid && !busy && (pending.current || !existing ||
    (existing.revision === confirmed && existing.source_version !== version));
  function edit() {
    pending.current = undefined;
    setMessage('');
    setFileError('');
    confirm(undefined);
    setCompare(false);
    setReviewed(undefined);
  }
  function attach(list: File[]) {
    if (busy || member) return;
    edit();
    const error = validate(list);
    setFileError(error);
    setFile(error ? undefined : list[0]);
    if (!error) setKind('media');
  }
  return <form ref={componentRef('quick.create', body || file ? 'draft' : 'open')} className="library-form quick-create" autoComplete="off"
    onDragOver={e => e.preventDefault()}
    onDrop={e => { e.preventDefault(); attach(Array.from(e.dataTransfer.files)); }}
    onPaste={e => {
      if (e.clipboardData.files.length) { e.preventDefault(); attach(Array.from(e.clipboardData.files)); }
    }}
    onSubmit={async e => {
      e.preventDefault();
      if (!canSave) return;
      setBusy(true);
      const controller = request.current = new AbortController();
      try {
        if (lookup && compare && !reviewed) {
          const latest = await lookupRevisions(library.client, name, controller.signal);
          setReviewed(latest);
          setMessage('Review the latest revisions before retrying.');
          return;
        }
        pending.current ??= prepareSource(kind, body, {
          source_id: name || defaults.id, source_version: version, base_revision: existing?.revision ?? 0,
          captured_at: captured ? new Date(captured).toISOString() : defaults.time,
        }, file, reviewed);
        const receipt = await pending.current(library.client, controller.signal);
        // A sync tick can invalidate reads while the final write receipt is in flight.
        if (mounted.current) {
          done(receipt.entity_id);
          library.refresh();
        }
      } catch (error) {
        if (!mounted.current) return;
        if (error instanceof ActionConflictError) {
          edit();
          setCompare(true);
          setMessage('Conflict. Check the latest revision before retrying.');
          library.refresh();
        } else setMessage(error instanceof SyntaxError ? 'Enter a JSON array of turns.' : failure(error));
      } finally { setBusy(false); }
    }}>
    <fieldset disabled={busy}>
      {kind === 'media' ? <p>{file?.name || 'Select an image or recording.'}
        <button type="button" onClick={() => { edit(); setFile(undefined); setKind('text'); }}>Use text</button></p>
        : !lookup && <textarea data-initial="" aria-label={kind === 'text' ? 'Source text' : 'Ordered turns · JSON array'}
          rows={6} required value={body} onChange={e => { edit(); setBody(e.target.value); }}
          maxLength={kind === 'text' ? 131072 : undefined}
          placeholder={kind === 'conversation' ? '[{"id":"t1","role":"user","text":"Hello"}]' : 'Write a note, paste or drop a file…'} />}
      {!member && <><label className="file-picker">Attach file<input aria-label="Original file" type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,image/jxl,.jxl,.m4a,audio/mp4,audio/x-m4a"
        onChange={e => { attach(Array.from(e.target.files ?? [])); e.target.value = ''; }} /></label>
      <details>
        <summary>Advanced</summary>
        <label>Source type<select value={kind} onChange={e => { edit(); setName(''); setKind(e.target.value); }}>
          <option value="text">Text</option>
          <option value="conversation">Conversation</option>
          <option value="media">Image or voice</option>
          {library.actions.includes('text_read') && library.workspace?.choices && <option value="existing">Existing graph text</option>}
        </select></label>
        {lookup ? <label>Existing text<select required value={name} onChange={e => { edit(); setName(e.target.value); }}>
          <option value="">Choose text</option>
          {library.workspace?.choices?.filter(row => row.kind !== 'entity').map(row =>
            <option key={row.entity_id} value={row.entity_id}>{row.title}</option>)}
        </select></label> : <label>Source name<input value={name} maxLength={256}
          placeholder="Generated automatically" onChange={e => { edit(); setName(e.target.value); }} /></label>}
        {!lookup && <>
          <label>Version<input value={version} maxLength={256} required onChange={e => { edit(); setVersion(e.target.value); }} /></label>
          <label>Captured locally · defaults to now<input type="datetime-local" step="1"
            value={captured} onChange={e => { edit(); setCaptured(e.target.value); }} /></label>
        </>}
      </details></>}
      {existing && !pending.current && <>
        <p>Current version {existing.source_version} · Revision {existing.revision}. Enter a new version to replace it.</p>
        <label><input type="checkbox" checked={confirmed === existing.revision}
          onChange={e => confirm(e.target.checked ? existing.revision : undefined)} /> Replace this version</label>
      </>}
      {lookup && reviewed && <p>Entity revision {reviewed.base_revision} · Text revision {reviewed.text_revision}</p>}
      {!permitted && <p>Connect with permission to save this source type.</p>}
      <button className="primary" disabled={!canSave}>{busy ? 'Saving…' : lookup && compare && !reviewed ? 'Compare revisions' : message ? 'Retry import' : member ? 'Create Note and add' : 'Save source'}</button>
    </fieldset>
    {(fileError || message) && <p role="alert">{fileError || message}</p>}
  </form>;
}
