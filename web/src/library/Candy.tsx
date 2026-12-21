import { componentRef } from '../learn/registry';
import { useEffect, useState } from 'react';
import { ActionError, type LibraryItem } from '@activity-logger/core';
import CandySticker from '../candy/CandySticker';
import { materials } from '../candy/materials';
import { failure, type Client } from './client';
import type { Library } from './LibraryGate';
import { usePrivateMedia } from './Media';
import { title } from './projection';

type Props = { library: Library; item: LibraryItem };

export function SourceSticker({ item, library, masked }: Props & { masked: boolean }) {
  const candy = masked ? undefined : item.candy;
  const asset = usePrivateMedia(library, item, candy?.private_asset ? 'candy' : undefined);
  return <CandySticker traits={[candy?.catalog ?? 'journal']} candy={candy} asset={asset?.sticker} />;
}

function useMutation(library: Library) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(task: () => Promise<unknown>) {
    if (busy || !library.online) return;
    setBusy(true);
    setError('');
    try {
      await task();
      library.refresh();
    } catch (error) { setError(failure(error)); }
    finally { setBusy(false); }
  }
  return { busy, run, alert: error && <p role="alert">{error}</p> };
}

export function MemoryIconEditor({ library, item }: Props) {
  const { run, busy, alert } = useMutation(library);
  const target = () => ({ entity_id: item.entity_id, base_revision: item.revision, operation_id: crypto.randomUUID() });
  const edit = (change: { catalog?: string; material?: string; svg?: string; image_id?: string; unlock?: boolean }) =>
    run(() => library.client.invoke('candy_set', { ...target(), ...change }));
  const images = library.items.filter(source => source.kind === 'image' && source.entity_id !== item.entity_id);
  const [svg, setSvg] = useState('');
  return <details ref={componentRef('memory.icon', item.candy?.locked ? 'locked' : 'unlocked')} className="library-form">
    <summary>Customize Memory Icon · {item.candy?.locked ? 'Locked' : 'Unlocked'}</summary>
    <fieldset disabled={busy || !library.online || !library.actions.includes('candy_set')}>
      <label>Material<select value={item.candy?.material ?? ''} onChange={e => edit({ material: e.target.value })}>
        <option value="" disabled>Catalog finish</option>
        {Object.entries(materials).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <p>Choosing a silhouette locks it against automatic changes.</p>
      <div className="actions">{['journal', 'reference', 'project', 'tool'].map(catalog =>
        <button key={catalog} onClick={() => edit({ catalog })}><CandySticker traits={[catalog]} />{catalog}</button>)}</div>
      {!!images.length && <label>Use private image<select value="" onChange={e => edit({ image_id: e.target.value })}>
        <option disabled value="">Choose an image</option>
        {images.map(image => <option key={image.entity_id} value={image.entity_id}>{title(image)}</option>)}
      </select></label>}
      <label>Static SVG<textarea maxLength={65536} rows={2} spellCheck={false} value={svg}
        onChange={e => setSvg(e.target.value)} /></label>
      <div className="actions">
        <button disabled={!svg} onClick={() => edit({ svg })}>Apply and lock</button>
        {item.candy?.locked && <button onClick={() => edit({ unlock: true })}>Unlock Memory Icon</button>}
      </div>
    </fieldset>
    {!item.candy?.locked && <button disabled={busy || !library.online || !library.actions.includes('candy_generate')}
      onClick={() => run(() => library.client.invoke('candy_generate', target()))}>Generate Memory Icon</button>}
    {alert}
  </details>;
}

const status = (client: Client) => client.invoke('candy_status', {});
type Book = Awaited<ReturnType<typeof status>>;

export function MemoryIconSettings({ library }: { library: Library }) {
  const [book, setBook] = useState<Book | null>();
  const [failed, fail] = useState(false);
  const { run, busy, alert } = useMutation(library);
  useEffect(() => {
    let valid = true;
    if (library.online) void status(library.client).then(value => {
      if (valid) setBook(value);
    }, error => {
      if (!valid) return;
      if (error instanceof ActionError && error.status === 404) setBook(null);
      else fail(true);
    });
    return () => { valid = false; };
  }, [library]);
  if (failed) return <p role="alert">Memory Icon settings unavailable.</p>;
  if (book === undefined) return <p>Checking Memory Icon…</p>;
  const admin = library.actions.includes('candy_configure');
  const target = () => ({ operation_id: crypto.randomUUID(), base_revision: book?.revision ?? 0 });
  return <div className="library-form">
    {book ? <>
      <h3>{book.active_model_id}</h3>
      <p>{book.health} · {book.spent_micros} micros spent or reserved</p>
      {book.candidate && <p>Candidate · {book.candidate}</p>}
      {library.actions.includes('candy_rollback') && book.previous_model_id && <button disabled={busy}
        onClick={() => run(() => library.client.invoke('candy_rollback', target()))}>
        Roll back to {book.previous_model_id}</button>}
      {library.actions.includes('candy_propose') && <form onSubmit={e => {
        e.preventDefault();
        const candidate = String(new FormData(e.currentTarget).get('candidate'));
        void run(() => library.client.invoke('candy_propose', { ...target(), candidate, adapter: 'genai-v1beta' }));
      }}>
        <label>Candidate model<input name="candidate" required maxLength={100} /></label>
        <p>One synthetic image. A passing canary automatically switches the active model.</p>
        <button disabled={busy || !!book.candidate}>Run canary</button>
      </form>}
      <details><summary>Run history</summary>{book.audit.map((entry, i) =>
        <p key={i}>{new Date(entry.at).toLocaleString()} · {entry.event} · {entry.model}</p>)}</details>
    </> : <p>No Memory Icon policy configured.</p>}
    {admin && <details open={!book}><summary>Set Memory Icon policy</summary>
      <form autoComplete="off" onSubmit={e => {
        e.preventDefault();
        const fields = new FormData(e.currentTarget);
        const number = (key: string) => Number(fields.get(key));
        void run(() => library.client.invoke('candy_configure', { ...target(), policy: {
          prompt: String(fields.get('prompt')), budget_micros: number('budget'), max_cost_micros: number('cost'),
          max_latency_ms: number('latency'), min_quality: number('quality'),
        } }));
      }}>
        <label>Prompt<textarea name="prompt" spellCheck={false} maxLength={2048} required /></label>
        <label>Total budget in micros<input name="budget" type="number" min="0" required /></label>
        <label>Cost cap per image in micros<input name="cost" type="number" min="1" required /></label>
        <label>Latency limit in ms<input name="latency" type="number" min="1" required /></label>
        <label>Minimum quality<input name="quality" type="number" min="0" max="1" step="any" required /></label>
        <button disabled={busy}>Save policy</button>
      </form>
    </details>}
    {alert}
  </div>;
}
