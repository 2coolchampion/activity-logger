import { componentRef } from '../learn/registry';
import { useEffect, useState } from 'react';
import type { LibraryItem } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { MemoryIconEditor } from './Candy';
import { InlineEditor } from './InlineEditor';
import { Media } from './Media';
import { failure } from './client';
import { facets, facetToken, title } from './projection';

type Props = { center?: boolean; library: Library; masked: boolean; open: (id: string) => void; filter: (value: string) => void };

export function SourceContent({ center, library, item, masked, open, filter }: Props & { item: LibraryItem }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [children, setChildren] = useState<string[]>();
  useEffect(() => {
    if (masked || !library.online || item.kind !== 'conversation') return;
    let valid = true;
    void library.client.invoke('source_get', { entity_id: item.entity_id }).then(result => {
      if (!valid) return;
      if (item.revision !== result.item.revision) return library.refresh();
      setChildren(result.children.filter(child => child.revision === library.byId.get(child.entity_id)?.revision)
        .map(child => child.entity_id));
    }, () => { if (valid) setMessage('Source unavailable. Refresh the library.'); });
    return () => { valid = false; };
  }, [library, masked, item]);
  const sources = (children ?? item.source_ids).flatMap(id => library.byId.get(id) ?? []);
  // Stream-backed projections without a versioned source cannot be imported in place.
  const canDraft = library.actions.includes('import_text') || (!library.online && library.canDraftText);
  const editable = center && !masked && !library.refreshing && item.kind === 'text' && canDraft &&
    item.source_id && item.captured_at ? { source_id: item.source_id, captured_at: item.captured_at,
      revision: item.revision, text: item.text } : undefined;
  return <article className="library-source">
    {center && !editable && <h2>{title(item)}</h2>}
    {!masked && (item.kind === 'voice' || item.kind === 'image') && <Media library={library} item={item} />}
    {editable ? <InlineEditor key={library.session + item.entity_id} library={library} note={editable} heading={title(item)} /> :
      item.text && item.text !== title(item) && <p className="protected">{item.text}</p>}
    {item.visual && <div className="actions">{facets(item).map(value =>
      <button key={value} onClick={() => filter('#' + facetToken(value))}>{value}</button>)}</div>}
    {!!sources.length && <div className="source-links">
      <h3>{item.kind === 'conversation' ? 'Conversation' : 'Sources'}</h3>
      {sources.map(source => <button key={source.entity_id} onClick={() => open(source.entity_id)}>
        {source.kind} · {title(source)}</button>)}
    </div>}
    <details ref={componentRef('source.details')} className="source-details">
      <summary>Details</summary>
      <small>{item.status} · Revision {item.revision} {item.source_version && '· Version ' + item.source_version}
        {item.captured_at && ' · ' + new Date(item.captured_at).toLocaleString()} {item.language}</small>
      {item.verified_at && <p>Verified {new Date(item.verified_at).toLocaleString()}
        {item.source_sensor_id && ' · ' + item.source_sensor_id}
        {item.stale_after && Date.parse(item.stale_after) <= Date.now() && ' · Refresh due'}</p>}
      {!masked && library.online && <>
        {!['turn', 'idea'].includes(item.kind) && <button disabled={busy || !library.actions.includes('enrichment_retry')} onClick={async () => {
          setBusy(true);
          try {
            await library.client.invoke('enrichment_retry', {
              entity_id: item.entity_id, base_revision: item.revision, operation_id: crypto.randomUUID(),
            });
            library.refresh();
          } catch (error) { setMessage(failure(error)); }
          finally { setBusy(false); }
        }}>{item.status === 'failed' || item.status === 'pending' ? 'Retry enrichment' : 'Refresh enrichment'}</button>}
        <MemoryIconEditor item={item} library={library} />
      </>}
    </details>
    {message && <p role="alert">{message}</p>}
  </article>;
}
