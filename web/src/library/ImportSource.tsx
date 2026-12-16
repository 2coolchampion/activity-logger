import { useEffect, useRef, useState } from 'react';
import type { Library } from './LibraryGate';
import { failure, type Client } from './client';
import { upload, type Source } from './upload';

function prepare(data: FormData, source: Source) {
  const operation_id = crypto.randomUUID();
  const text = String(data.get('body'));
  switch (data.get('kind')) {
    case 'existing': return async (client: Client) => {
      const entity_id = source.source_id;
      const entity = await client.invoke('entity_get', { entity_id });
      if (entity.status !== 'found') throw Error('Unavailable');
      const text = await client.invoke('text_read', { entity_id, streamer_mode: true });
      return client.invoke('enrichment_retry', {
        entity_id, operation_id, base_revision: entity.revision, text_revision: text.revision,
      });
    };
    case 'media': return upload(data.get('file') as File, source);
    case 'conversation': {
      const turns = JSON.parse(text);
      return (client: Client) => client.invoke('import_chat', { ...source, operation_id, turns });
    }
    default: return (client: Client) => client.invoke('import_text', { ...source, text, operation_id });
  }
}

export function ImportSource({ library, done }: { library: Library; done: (id: string) => void }) {
  const [kind, setKind] = useState('text');
  const [name, setName] = useState('');
  const existing = library.items.find(item => item.source_id === name && !['turn', 'idea'].includes(item.kind));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<ReturnType<typeof prepare> | undefined>(undefined);
  const [controller] = useState(() => new AbortController());
  useEffect(() => () => controller.abort(), [controller]);
  return <form className="library-form" autoComplete="off"
    onChange={() => { pending.current = undefined; setMessage(''); }}
    onSubmit={async e => {
      e.preventDefault();
      if (busy || !library.online) return;
      setBusy(true);
      const data = new FormData(e.currentTarget);
      try {
        const captured = String(data.get('captured'));
        pending.current ??= prepare(data, {
          source_id: name, source_version: String(data.get('version')), base_revision: existing?.revision ?? 0,
          captured_at: captured ? new Date(captured).toISOString()
            : existing?.source_version === data.get('version') && existing.captured_at || new Date().toISOString(),
        });
        const receipt = await pending.current(library.client, controller.signal);
        if (!controller.signal.aborted) {
          done(receipt.entity_id);
          library.refresh();
        }
      } catch (error) {
        setMessage(error instanceof SyntaxError ? 'Enter a JSON array of turns.' : failure(error));
      } finally { setBusy(false); }
    }}>
    <fieldset disabled={busy}>
      <label>Source type<select name="kind" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="text">Text</option><option value="conversation">Conversation</option>
        {library.actions.includes('text_read') && <option value="existing">Existing graph text</option>}
        <option value="media" disabled={!library.actions.includes('media_stage')}>Image or voice</option>
      </select></label>
      {kind === 'media' && <label>Original file · Images up to 20 MB (20,000,000 bytes) · Audio up to 32 MiB
        <input name="file" required type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,image/jxl,.jxl,.m4a,audio/mp4,audio/x-m4a"
        onChange={e => setName(e.currentTarget.files?.[0]?.name ?? '')} /></label>}
      <label>{kind === 'existing' ? 'Entity ID' : 'Source ID'}<input value={name} maxLength={256} required onChange={e => setName(e.target.value)} /></label>
      {kind !== 'existing' && <><label>Version<input name="version" maxLength={256} required defaultValue="1" /></label>
      <label>Captured locally · defaults to now<input name="captured" type="datetime-local" step="1" /></label></>}
      {kind !== 'media' && kind !== 'existing' && <label>{kind === 'text' ? 'Source text' : 'Ordered turns · JSON array'}
        <textarea rows={6} key={kind} required name="body" spellCheck={false}
          placeholder={kind === 'conversation' ? '[{"id":"t1","role":"user","text":"Hello"}]' : ''} /></label>}
      {existing && <p>Existing source at revision {existing.revision}. Change the version to replace it.</p>}
      <button disabled={!library.online}>{busy ? 'Saving…' : message ? 'Retry import' : 'Save source'}</button>
    </fieldset>
    {message && <p role="alert">{message}</p>}
  </form>;
}
