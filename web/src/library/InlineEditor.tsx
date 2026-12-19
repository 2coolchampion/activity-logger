import { createPortal } from 'react-dom';
import { PageText } from './PageText';
import { useLayoutEffect, useRef, useState } from 'react';
import { ActionConflictError } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { changeDraft, draftStore, moveHistory, persistEdit, snapshot, type Note, type TextDraft } from './drafts';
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
  const [card, setCard] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const field = useRef<HTMLTextAreaElement>(null);
  const dirty = !!draft && draft.text !== note.text;
  const changed = dirty && draft.baseRevision !== note.revision;
  useLayoutEffect(() => {
    setCard(field.current!.closest<HTMLElement>('.center'));
  }, []);
  useLayoutEffect(() => {
    if (draft && !dirty) store.clear(draft);
  }, [store, dirty, draft]);
  const text = draft?.text ?? note.text;
  const ready =
    library.online &&
    library.actions.includes('import_text') &&
    !!library.workspace &&
    !library.refreshing &&
    !busy &&
    !changed &&
    dirty &&
    !!text.trim();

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
      {heading === note.text ? (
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
          <p className="protected">{note.text}</p>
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
      {dirty && !library.online && <small>Offline. Reconnect to save.</small>}
      {message && !changed && <p role="alert">{message}</p>}
      {dirty && store.temporary() && <small role="status">Storage unavailable. Copy before reloading.</small>}
    </div>
  );
}
