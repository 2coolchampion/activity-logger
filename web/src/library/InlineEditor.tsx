import { createPortal } from 'react-dom';
import { PageText } from './PageText';
import { useLayoutEffect, useRef, useState } from 'react';
import { changeDraft, draftStore, moveHistory, persistEdit, type Note, type TextDraft } from './drafts';
import './library.css';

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

export function InlineEditor({ note, heading, onSave }: {
  note: Note; heading: string; onSave: (text: string, baseRevision: number) => Promise<void>;
}) {
  const [store] = useState(() => draftStore(note.entityId));
  const [draft, setDraft] = useState(store.read);
  const [card, setCard] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const field = useRef<HTMLTextAreaElement>(null);
  const dirty = !!draft && draft.text !== note.body;
  const changed = dirty && draft.baseRevision !== note.revision;
  useLayoutEffect(() => {
    setCard(field.current!.closest<HTMLElement>('.center'));
  }, []);
  useLayoutEffect(() => {
    if (draft && !dirty) store.clear(draft);
  }, [store, dirty, draft]);
  const text = draft?.text ?? note.body;
  const ready = !busy && !changed && dirty && !!text.trim();

  function update(next: TextDraft) {
    setDraft(next);
    persistEdit(store, note, draft, next);
    setMessage('');
  }

  function exit(clear = false) {
    if (clear && draft) {
      // Discard and successful saves must leave newer edits from another tab alone.
      setDraft(store.clear(draft));
      setMessage('');
    }
    field.current?.blur();
  }

  function history(direction: 'undo' | 'redo') {
    if (!busy && draft?.[direction].length) update(moveHistory(draft, direction));
    field.current?.focus();
  }

  async function save() {
    if (!ready || !draft) return;
    setBusy(true);
    try {
      await onSave(draft.text, draft.baseRevision);
      exit(true);
    } catch {
      setMessage('Could not save this draft.');
    } finally {
      setBusy(false);
    }
  }

  const page = (
    <PageText
      ref={field}
      aria-label="Edit note"
      readOnly={busy}
      maxLength={131072}
      value={text}
      onChange={(event) => update(changeDraft(note, draft, event.target.value))}
    />
  );
  return (
    <div
      className="inline-editor"
      onKeyDown={(event) => {
        const command = editorCommand(event.nativeEvent);
        if (!command) return;
        event.preventDefault();
        event.stopPropagation();
        if (command === 'save') void save();
        else if (command === 'exit') exit();
        else history(command);
      }}
    >
      {heading === note.body ? (
        <h2>{page}</h2>
      ) : (
        <>
          <h2>{heading}</h2>
          {page}
        </>
      )}
      {dirty &&
        card &&
        createPortal(
          <div
            className="note-tools"
            role="group"
            aria-label="Unsaved draft"
            onMouseDown={(event) => event.preventDefault()}
          >
            <button disabled={busy || !draft.undo.length} onClick={() => history('undo')}>
              Undo
            </button>
            <button disabled={busy || !draft.redo.length} onClick={() => history('redo')}>
              Redo
            </button>
            <button disabled={!ready} onClick={save}>
              {busy ? 'Saving…' : message ? 'Retry save' : 'Save'}
            </button>
            <button disabled={busy} onClick={() => exit(true)}>
              Discard
            </button>
          </div>,
          card,
        )}
      {changed && (
        <div role="alert">
          Conflict. Latest revision {note.revision}
          <p className="protected">{note.body}</p>
          <button
            disabled={busy}
            onClick={() =>
              update({
                ...draft,
                operationId: crypto.randomUUID(),
                baseRevision: note.revision,
                updatedAt: Date.now(),
                typing: undefined,
              })
            }
          >
            Keep draft over this revision
          </button>
        </div>
      )}
      {message && !changed && <p role="alert">{message}</p>}
      {dirty && store.temporary() && <small role="status">Storage unavailable. Copy before reloading.</small>}
    </div>
  );
}
