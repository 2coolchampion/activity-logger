import { useHotkey } from '@tanstack/react-hotkeys';
import type { GraphEntity } from '@activity-logger/core';
import { useLayoutEffect, useReducer, useRef, useState } from 'react';
import { changeDraft, moveHistory, resumeDraft } from './drafts';

export function InlineEditor({ entity, saved }: { entity: GraphEntity; saved: () => void }) {
  const [session] = useState(() => resumeDraft(entity, saved));
  const [, render] = useReducer(n => n + 1, 0);
  const target = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    session.notify = render;
    const flush = () => { void session.flush(); };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      session.notify = () => {};
      flush();
    };
  }, [session]);
  useLayoutEffect(() => session.sync(entity), [session, entity]);

  const options = { target, ignoreInputs: false };
  function history(direction: 'undo' | 'redo') {
    const next = moveHistory(session.draft, direction);
    if (next !== session.draft) session.edit(next);
  }
  const redo = () => history('redo');
  useHotkey('Mod+S', () => session.flush(), {
    ...options, meta: { name: 'Save text', description: 'Save the current edit immediately' },
  });
  useHotkey('Mod+Z', () => history('undo'), { ...options, meta: { name: 'Undo', description: 'Undo a text edit' } });
  const repeat = { ...options, meta: { name: 'Redo', description: 'Restore an undone edit' } };
  useHotkey('Mod+Shift+Z', redo, repeat);
  useHotkey('Control+Y', redo, repeat);

  return <>
    <textarea aria-label="Entity text" placeholder="Write something…" ref={target}
      value={session.draft.text} readOnly={session.busy && !!session.error}
      onChange={event => session.edit(changeDraft(session.draft, event.target.value))}
      onBlur={() => session.flush()} />
    {session.error && <div role="alert">{session.error}
      <button disabled={session.busy} onClick={() => session.reload()}>Reload</button>
      <button disabled={session.busy} onClick={() => session.flush(session.conflict ? 'overwrite' : 'retry')}>
        {session.conflict ? 'Overwrite' : 'Retry'}
      </button>
    </div>}
  </>;
}
