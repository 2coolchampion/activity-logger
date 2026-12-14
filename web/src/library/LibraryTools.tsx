import { useEffect, useState } from 'react';
import type { Phase2Item } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { ImportSource } from './ImportSource';
import { CandyEditor, Playbook } from './Candy';
import { Runner } from './Runner';
import { Media } from './Media';
import { failure } from './client';
import { facets, facetToken, title } from './projection';

type Props = { library: Library; masked: boolean; open: (id: string) => void; filter: (value: string) => void };

export function LibraryTools({ library, masked, open, filter }: Props) {
  const [panel, show] = useState('');
  const candy = library.online && library.actions.includes('candy_status');
  const runner = library.actions.includes('playbook_preview');
  useEffect(() => { if (masked) show(''); }, [masked]);
  return <>
    <button aria-expanded={!!panel} onClick={() => show(panel ? '' : 'Library')}>Library</button>
    {panel && <section className="library-panel" aria-label="Private library">
      <header><h2>{panel}</h2><button aria-label="Close library" onClick={() => show('')}>×</button></header>
      <div className="actions">
        <button disabled={masked} onClick={() => show('Library')}>Browse</button>
        <button disabled={masked || !library.online} onClick={() => show('Import')}>Import</button>
        <button disabled={masked || !candy} onClick={() => show('Playbook')}>Playbook</button>
        {runner && <button disabled={masked || !library.online} onClick={() => show('Runner')}>Runner</button>}
      </div>
      {!masked && panel === 'Library' && <>
        {(library.offline || (library.online && library.searchPartition)) && <>
          <label><input type="checkbox" checked={!!library.offline}
            onChange={event => library.setOfflineSearch(event.target.checked)} /> Offline related matches</label>
          <p>Save a local index for this session. Matches use word fragments and a small English and Croatian
            synonym list. Streamer Mode and Narrow access clear the index.</p>
          {library.offline && <p role="status">{library.offline.index
            ? 'Offline search ready' : 'Preparing offline search…'}</p>}
        </>}
        <h3>Sources</h3>
        <div className="actions">{['text', 'voice', 'image', 'conversation', 'idea', 'turn'].map(kind =>
          <button key={kind} onClick={() => { filter('#' + kind); show(''); }}>{kind}</button>)}</div>
        <h3>Visual facets</h3>
        <div className="actions">{[...new Set(library.items.flatMap(facets))].sort().map(value =>
          <button key={value} onClick={() => { filter('#' + facetToken(value)); show(''); }}>{value}</button>)}</div>
        <p>Use ↑ ↓ to select, Enter to focus or Shift + Enter to Peek.</p>
      </>}
      {!masked && panel === 'Import' && <ImportSource library={library} done={id => { open(id); show(''); }} />}
      {!masked && panel === 'Playbook' && candy && <Playbook library={library} />}
      {!masked && panel === 'Runner' && runner && <Runner key={library.actions.join()} library={library} />}
      <div className="actions">
        <button disabled={!library.online} onClick={library.refresh}>Refresh library</button>
        <button onClick={library.logout}>Sign out</button>
      </div>
    </section>}
  </>;
}

export function SourceContent({ library, item, masked, open, filter }: Props & { item: Phase2Item }) {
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
  return <article className="library-source">
    <small>{item.status} · Revision {item.revision} {item.source_version && '· Version ' + item.source_version}
      {item.captured_at && ' · ' + new Date(item.captured_at).toLocaleString()} {item.language}</small>
    {!masked && (item.kind === 'voice' || item.kind === 'image') && <Media library={library} item={item} />}
    {item.text && <p className="protected">{item.text}</p>}
    {item.visual && <div className="actions">{facets(item).map(value =>
      <button key={value} onClick={() => filter('#' + facetToken(value))}>{value}</button>)}</div>}
    {item.verified_at && <p>Verified {new Date(item.verified_at).toLocaleString()}
      {item.source_sensor_id && ' · ' + item.source_sensor_id}
      {item.stale_after && Date.parse(item.stale_after) <= Date.now() && ' · Refresh due'}</p>}
    {!!sources.length && <div className="source-links">
      <h3>{item.kind === 'conversation' ? 'Conversation' : 'Sources'}</h3>
      {sources.map(source => <button key={source.entity_id} onClick={() => open(source.entity_id)}>
        {source.kind} · {title(source)}</button>)}
    </div>}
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
      <CandyEditor item={item} library={library} />
    </>}
    {message && <p role="alert">{message}</p>}
  </article>;
}
