import { useRef, useState, type RefObject } from 'react';
import { ActionConflictError } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { changeDraft, draftStore, moveHistory, snapshot, type Note, type TextDraft } from './drafts';
import { failure } from './client';

type Stroke = Pick<KeyboardEvent, 'key'> &
  Partial<Pick<KeyboardEvent, 'isComposing' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>>;

export function editorCommand(event: Stroke) {
  if (event.isComposing || event.altKey) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    if (key === 's' || key === 'enter') return 'save';
    if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
    if (event.ctrlKey && key === 'y') return 'redo';
  } else if (key === 'escape') return 'exit';
}

export function InlineEditor({ library, note, heading }: { library: Library; note: Note; heading: string }) {
  const [store] = useState(() => {
    // Keep drafts through session renewal, scoped to the same owner and access policy.
    const [tenant, , actor, policy] = JSON.parse(library.session);
    return draftStore(JSON.stringify([tenant, actor, policy]), note);
  });
  const [draft, setDraft] = useState(store.read);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const changed = draft && draft.baseRevision !== note.revision;
  const text = draft?.text ?? note.text;
  const ready = library.online && library.actions.includes('import_text') && !!library.workspace &&
    !library.refreshing && !busy && !changed && !!draft && !!text.trim();

  function update(next: TextDraft) {
    setDraft(next);
    store.write(next);
    setMessage('');
  }

  function exit(clear = false) {
    if (clear && draft) {
      // Discard and successful saves must leave newer edits from another tab alone.
      setDraft(store.clear(draft));
      setMessage('');
    }
    setEditing(false);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }

  function history(direction: 'undo' | 'redo') {
    if (!busy && draft?.[direction].length) update(moveHistory(draft, direction));
    field.current?.focus();
  }

  async function save() {
    if (!ready || !draft || library.expires <= Date.now()) return;
    setBusy(true);
    try {
      // Revalidate session, permission partition and replica epoch immediately before writing.
      await library.workspaceClient(library.workspace!.partition).invoke('import_text', snapshot(note, draft));
      exit(true);
      library.refresh();
    } catch (error) {
      if (error instanceof ActionConflictError) {
        setMessage('Conflict. Review the latest revision before retrying.');
        library.refresh();
      } else setMessage(failure(error));
    } finally { setBusy(false); }
  }

  const titleOnly = heading === note.text;
  const preview = <button type="button" ref={opener} className="note-preview protected" aria-label="Edit note"
    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
    onClick={event => {
      const selection = window.getSelection();
      if (event.detail && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
      setEditing(true);
    }}>{text || 'Edit note'}</button>;
  return <div className={editing ? 'inline-editor' : 'inline-note'} onKeyDown={event => {
    if (!editing) return;
    const command = editorCommand(event.nativeEvent);
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    if (command === 'save') void save();
    else if (command === 'exit') exit();
    else history(command);
  }}>
    {!titleOnly && <h2>{heading}</h2>}
    {!editing ? (titleOnly ? <h2>{preview}</h2> : preview) : <>
      <InlineNoteEditor note={note} draft={draft} field={field} ready={ready} busy={busy}
        retry={!!message} change={value => update(changeDraft(note, draft, value))}
        undo={() => history('undo')} redo={() => history('redo')} save={save} discard={() => exit(true)} />
      {changed && <div role="alert">Conflict. Latest revision {note.revision}
        <p className="protected">{note.text}</p>
        <button disabled={busy} onClick={() => update({ ...draft, operationId: crypto.randomUUID(),
          baseRevision: note.revision, updatedAt: Date.now(), typing: undefined })}>Keep draft over this revision</button>
      </div>}
      {!library.online && <small>Offline. Reconnect to save.</small>}
      {message && !changed && <p role="alert">{message}</p>}
    </>}
    {!editing && changed && <small role="alert">Conflict. Open the draft to review the latest revision.</small>}
    {draft && <small role="status">Unsaved draft{store.temporary() && ' · Storage unavailable. Copy before reloading.'}</small>}
  </div>;
}

// Presentation only. Storage, keyboard commands and optimistic writes stay in InlineEditor.
type EditorProps = {
  note: Note;
  draft?: TextDraft;
  field: RefObject<HTMLTextAreaElement | null>;
  ready: boolean;
  busy: boolean;
  retry: boolean;
  change: (value: string) => void;
  undo: () => void;
  redo: () => void;
  save: () => Promise<void>;
  discard: () => void;
};

function InlineNoteEditor({ note, draft, field, ready, busy, retry, change, undo, redo, save, discard }: EditorProps) {
  const text = draft?.text ?? note.text;
  return <>
    <textarea ref={field} autoFocus aria-label="Note text" rows={Math.min(16, Math.max(4, text.split('\n').length))}
      readOnly={busy} maxLength={131072} value={text}
      onChange={event => change(event.currentTarget.value)} />
    <div className="actions">
      <button disabled={busy || !draft?.undo.length} onClick={undo}>Undo</button>
      <button disabled={busy || !draft?.redo.length} onClick={redo}>Redo</button>
      <button disabled={!ready} onClick={save}>{busy ? 'Saving…' : retry ? 'Retry save' : 'Save'}</button>
      <button disabled={busy} onClick={discard}>Discard</button>
    </div>
  </>;
}
