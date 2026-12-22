import type { GraphEntity } from '@activity-logger/core';
import { ApiError, getEntity, updateEntityText } from '../api';

type TextDraft = {
  text: string;
  updatedAt: number;
  undo: string[];
  redo: string[];
  typing?: { offset: number; delta: number };
};

export function changeDraft(previous: TextDraft, text: string, updatedAt = Date.now()): TextDraft {
  const before = previous.text;
  const delta = text.length - before.length;
  let typing: TextDraft['typing'];
  if (Math.abs(delta) === 1) {
    const longer = delta > 0 ? text : before;
    const shorter = delta > 0 ? before : text;
    let offset = 0;
    while (offset < shorter.length && shorter[offset] === longer[offset]) offset++;
    if (shorter.slice(offset) === longer.slice(offset + 1)) typing = { offset, delta };
  }
  const prior = previous.typing;
  const grouped = typing && prior && delta === prior.delta &&
    (typing.offset === prior.offset + delta || (delta < 0 && typing.offset === prior.offset)) &&
    updatedAt >= previous.updatedAt && updatedAt - previous.updatedAt < 600;
  return { text, updatedAt,
    typing, redo: [], undo: grouped ? previous.undo : push(previous.undo, before) };
}

function push(history: string[], value: string) {
  const next = [...history, value].slice(-50);
  let size = 0;
  for (let i = next.length - 1; i >= 0; i--) {
    size += next[i].length;
    if (size > 500_000) return next.slice(i + 1);
  }
  return next;
}

export function moveHistory(draft: TextDraft, direction: 'undo' | 'redo'): TextDraft {
  const text = draft[direction].at(-1);
  if (text === undefined) return draft;
  const opposite = direction === 'undo' ? 'redo' : 'undo';
  return { ...draft, text, typing: undefined, updatedAt: Date.now(),
    [direction]: draft[direction].slice(0, -1), [opposite]: push(draft[opposite], draft.text) };
}

const fresh = (text: string): TextDraft => ({ text, undo: [], redo: [], updatedAt: 0 });

// Only unsaved edits outlive their card, including a conflict discovered during unmount.
const pending = new Map<string, ReturnType<typeof editSession>>();

export function discardDraft(id: string) {
  return pending.get(id)?.discard();
}

type TextSource = Pick<GraphEntity, 'id' | 'plain_text' | 'revision'>;

function editSession(entity: TextSource, saved: () => void) {
  const { id } = entity;
  let base = entity.plain_text;
  let revision = entity.revision;
  let timer: ReturnType<typeof setTimeout>;
  let discarded = false;
  const session = {
    draft: fresh(base), busy: false, error: '', conflict: false,
    notify: () => {},
    sync(entity: TextSource) {
      if (discarded || session.busy || session.error || pending.has(id) ||
          base !== session.draft.text || entity.revision <= revision) return;
      base = entity.plain_text;
      revision = entity.revision;
      session.draft = fresh(base);
      session.notify();
    },
    discard() {
      discarded = true;
      clearTimeout(timer);
      pending.delete(id);
      return () => {
        discarded = false;
        session.edit(session.draft);
      };
    },
    edit(next: TextDraft) {
      if (discarded) return;
      session.draft = next;
      pending.set(id, session);
      clearTimeout(timer);
      timer = setTimeout(() => session.flush(), 400);
      session.notify();
    },
    async flush(mode?: 'overwrite' | 'retry') {
      clearTimeout(timer);
      if (discarded || session.busy || (session.error && !mode)) return;
      let overwrite = mode === 'overwrite';
      session.busy = true;
      session.notify();
      try {
        // Serialize writes. Edits made during the PUT use its returned revision.
        while (overwrite || base !== session.draft.text) {
          const result = await updateEntityText(id, session.draft.text, overwrite ? undefined : revision);
          revision = result.revision;
          base = result.plain_text;
          if (discarded) return;
          overwrite = false;
          saved();
        }
        session.error = '';
        session.conflict = false;
        pending.delete(id);
      } catch (error) {
        if (discarded) return;
        session.conflict = error instanceof ApiError && error.status === 409;
        session.error = session.conflict ? 'Conflict. The text changed elsewhere.' : 'Could not save text.';
      } finally {
        session.busy = false;
        session.notify();
      }
    },
    async reload() {
      if (discarded) return;
      session.busy = true;
      session.notify();
      try {
        const latest = await getEntity(id);
        if (discarded) return;
        base = latest.plain_text;
        revision = latest.revision;
        session.draft = fresh(base);
        session.error = '';
        session.conflict = false;
        pending.delete(id);
        saved();
      } catch {
        session.error = 'Could not reload text.';
      } finally {
        session.busy = false;
        session.notify();
      }
    },
  };
  return session;
}

export const resumeDraft = (entity: TextSource, saved: () => void) =>
  pending.get(entity.id) ?? editSession(entity, saved);
