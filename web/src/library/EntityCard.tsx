import { useState, type Ref } from 'react';
import type { BlobMetadata, GraphEntity, GraphEntityDetail } from '@activity-logger/core';
import { createEdge, deleteBlob, deleteEdge, deleteEntity, patchEntity, uploadBlob } from '../api';
import { traitValue } from '../entities';
import { Icon } from '../Icon';
import { discardDraft } from './drafts';
import { InlineEditor } from './InlineEditor';
import './library.css';

function Attachment({ blob }: { blob: BlobMetadata }) {
  const url = '/api/blobs/' + encodeURIComponent(blob.id);
  return <>
    {/^image\/(png|jpeg|webp|gif)$/.test(blob.mime) && <img src={url} alt={blob.name} />}
    {blob.mime.startsWith('audio/') && <audio controls src={url} />}
    {blob.mime === 'application/pdf' && <a href={url} target="_blank" rel="noopener">Open PDF</a>}
    <a download={blob.name} href={url}>{blob.name}</a>
    <small>{blob.size.toLocaleString()} bytes</small>
  </>;
}

type Editing = {
  items: GraphEntity[];
  refresh: () => void;
  deleted: () => void;
  file?: Ref<HTMLInputElement>;
};

export function EntityCard({ item, edit, open, peek }: {
  item: GraphEntityDetail;
  edit?: Editing;
  open: (id: string) => void;
  peek: (id: string, origin: HTMLElement) => void;
}) {
  const { id, title, traits, blob, is_root } = item;
  const [error, setError] = useState('');
  function change(operation: Promise<unknown>, done = edit?.refresh) {
    setError('');
    operation.then(done).catch(error => setError(error.message));
  }
  const patch = (fields: Parameters<typeof patchEntity>[1]) => change(patchEntity(id, fields));
  const entries = Object.entries(traits);
  return <>
    {edit ? <>
      <input className="entity-title" aria-label="Entity title" key={title} defaultValue={title}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
        onBlur={({ currentTarget: field }) => {
          const value = field.value.trim();
          field.value = value || title;
          if (!value) setError('Title cannot be empty.');
          else if (value !== title) patch({ title: value });
        }} />
      <InlineEditor entity={item} saved={edit.refresh} />
    </> : <p className="preview-text">{item.plain_text.slice(0, 360)}{item.plain_text.length > 360 && '…'}</p>}

    {(edit || blob) && <div className="attachment actions">
      {blob && <Attachment blob={blob} />}
      {edit && <>
        <label>Attach File<input type="file" ref={edit.file} onChange={event => {
          const file = event.target.files?.[0];
          if (file) change(uploadBlob(id, file, file.name));
          event.target.value = '';
        }} /></label>
        {blob && <button onClick={() => change(deleteBlob(id))}>Remove</button>}
      </>}
    </div>}

    {edit && <div className="actions">
      <h3>Traits</h3>
      <button aria-pressed={is_root} onClick={() => patch({ is_root: !is_root })}>
        {is_root && <Icon name="check" size={14} />}Root Node
      </button>
    </div>}
    <div className="traits actions">
      {entries.map(([key, value]) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return edit ? <div key={key} className="trait">
          <label>{key}<input key={text} defaultValue={text}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
            onBlur={e => {
              if (text !== e.target.value) patch({ traits: { ...traits, [key]: traitValue(e.target.value) } });
            }} /></label>
          <button aria-label={'Remove ' + key} onClick={() => {
            const next = { ...traits };
            delete next[key];
            patch({ traits: next });
          }}>×</button>
        </div> : <span key={key}>{key}: {text}</span>;
      })}
      {edit && <form onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const key = String(data.get('key')).trim();
        if (!key) return setError('Enter a trait key.');
        patch({ traits: { ...traits, [key]: traitValue(String(data.get('value'))) } });
        form.reset();
      }}>
        <input aria-label="Trait key" placeholder="Key" name="key" required />
        <input aria-label="Trait value" placeholder="Value" name="value" />
        <button>Add trait</button>
      </form>}
    </div>

    {(['children', 'backlinks'] as const).map(direction => <section key={direction} className="links"
      aria-label={direction === 'children' ? 'Children' : 'Backlinks'}>
      <div className="actions">
        <h3>{direction === 'children' ? 'Children' : 'Backlinks / Parents'}</h3>
        {edit && direction === 'children' && <select aria-label="Link child" value=""
          onChange={e => change(createEdge(id, e.target.value))}>
          <option value="" disabled>Link child</option>
          {edit.items.map(other => <option key={other.id} value={other.id}>{other.title}</option>)}
        </select>}
      </div>
      {item[direction].map(({ edge_id, entity }) => <div key={edge_id} className="entity-row">
        <button onClick={e => edit ? open(entity.id) : peek(entity.id, e.currentTarget)}
          onContextMenu={e => { e.preventDefault(); peek(entity.id, e.currentTarget); }}>{entity.title}</button>
        {edit && <>
          <button onClick={e => peek(entity.id, e.currentTarget)}>Peek</button>
          <button onClick={() => change(deleteEdge(edge_id))}>Unlink</button>
        </>}
      </div>)}
    </section>)}
    {error && <p role="alert">{error}</p>}
    {edit && <button className="delete" onMouseDown={e => e.preventDefault()} onClick={() => {
      const restore = discardDraft(id);
      deleteEntity(id).then(edit.deleted, error => {
        restore?.();
        setError(error.message);
      });
    }}>Delete Entity</button>}
  </>;
}
