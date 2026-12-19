export type Note = { source_id: string; captured_at: string; text: string; revision: number };
type Disk = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type TextDraft = {
  sourceId: string;
  operationId: string;
  baseRevision: number;
  text: string;
  updatedAt: number;
  undo: string[];
  redo: string[];
  typing?: { offset: number; delta: number };
};

export function changeDraft(note: Note, previous: TextDraft | undefined, text: string, updatedAt = Date.now()): TextDraft {
  const before = previous?.text ?? note.text;
  const delta = text.length - before.length;
  let typing: TextDraft['typing'];
  if (Math.abs(delta) === 1) {
    const longer = delta > 0 ? text : before;
    const shorter = delta > 0 ? before : text;
    let offset = 0;
    while (offset < shorter.length && shorter[offset] === longer[offset]) offset++;
    if (shorter.slice(offset) === longer.slice(offset + 1)) typing = { offset, delta };
  }
  const prior = previous?.typing;
  const grouped = previous && typing && prior && delta === prior.delta &&
    (typing.offset === prior.offset + delta || (delta < 0 && typing.offset === prior.offset)) &&
    updatedAt >= previous.updatedAt && updatedAt - previous.updatedAt < 600;
  return { operationId: crypto.randomUUID(), sourceId: note.source_id, baseRevision: previous?.baseRevision ?? note.revision, text, updatedAt,
    typing, redo: [], undo: grouped ? previous.undo : push(previous?.undo ?? [], before) };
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
  return { ...draft, operationId: crypto.randomUUID(), text, typing: undefined, updatedAt: Date.now(),
    [direction]: draft[direction].slice(0, -1), [opposite]: push(draft[opposite], draft.text) };
}

const memory = new Map<string, TextDraft | undefined>();

function validHistory(stack: unknown) {
  return Array.isArray(stack) && stack.length <= 50 &&
    stack.every(value => typeof value === 'string' && value.length <= 131072);
}

export function draftStore(account: string, note: Note, disk?: Disk) {
  const key = 'canvas-text-draft:' + JSON.stringify([account, note.source_id]);
  return {
    temporary: () => memory.has(key),
    read(): TextDraft | undefined {
      if (memory.has(key)) return memory.get(key);
      try {
        const draft = JSON.parse((disk ?? localStorage).getItem(key) ?? 'null');
        if (draft?.sourceId === note.source_id && Number.isSafeInteger(draft.baseRevision) && draft.baseRevision > 0 &&
          typeof draft.operationId === 'string' && /^[a-f0-9-]{36}$/.test(draft.operationId) &&
          typeof draft.text === 'string' && draft.text.length <= 131072 && Number.isFinite(draft.updatedAt) &&
          validHistory(draft.undo) && validHistory(draft.redo)) return draft;
      } catch { /* Blocked storage or malformed data. */ }
    },
    write(draft: TextDraft) {
      // Under quota pressure prioritize the current text over older history.
      for (const depth of [50, 1, 0]) {
        try {
          const undo = depth ? draft.undo.slice(-depth) : [];
          const redo = depth ? draft.redo.slice(-depth) : [];
          (disk ?? localStorage).setItem(key, JSON.stringify({ ...draft, undo, redo }));
          memory.delete(key);
          return true;
        } catch { /* Retry with less history. */ }
      }
      memory.set(key, draft);
      return false;
    },
    clear(expected: TextDraft) {
      const current = this.read();
      if (current?.operationId !== expected.operationId) return current;
      try {
        (disk ?? localStorage).removeItem(key);
        memory.delete(key);
      } catch { memory.set(key, undefined); }
    },
  };
}

export function snapshot(note: Note, draft: TextDraft) {
  return {
    operation_id: draft.operationId, source_version: draft.operationId,
    source_id: note.source_id, captured_at: note.captured_at,
    text: draft.text, base_revision: draft.baseRevision,
  };
}

// Keep redo available in this editor, but never retain a clean snapshot on disk.
export function persistEdit(store: ReturnType<typeof draftStore>, note: Note, previous: TextDraft | undefined, next: TextDraft) {
  if (next.text !== note.text) store.write(next);
  else if (previous) store.clear(previous);
  return next.text !== note.text;
}
