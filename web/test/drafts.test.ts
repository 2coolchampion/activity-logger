import { editorCommand } from '../src/library/InlineEditor';
import { expect, it } from 'vitest';
import { persistEdit, draftStore, changeDraft, moveHistory } from '../src/library/drafts';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
const note = { entityId: 'one', body: 'A', revision: 2 };
it('persists typing across restarts with its original revision, isolated by entity', () => {
  const disk = storage();
  const store = draftStore(note.entityId, disk);
  const draft = changeDraft(note, undefined, 'Ab', 1000);
  expect(store.write(draft)).toBe(true);
  expect(draftStore(note.entityId, disk).read()).toEqual(draft);
  expect(draftStore('two', disk).read()).toBeUndefined();
  store.clear(draft);
  expect(store.read()).toBeUndefined();
});

it('coalesces typing, persists redo, drops redo on edits and bounds history', () => {
  const disk = storage();
  const store = draftStore('one', disk);
  let draft = changeDraft(note, undefined, 'Ab', 1000);
  draft = changeDraft(note, draft, 'Abc', 1100);
  draft = changeDraft(note, draft, 'Abcd', 2200);
  draft = moveHistory(draft, 'undo');
  expect(draft.text).toBe('Abc');
  store.write(draft);
  expect(moveHistory(draftStore('one', disk).read()!, 'redo').text).toBe('Abcd');
  expect(moveHistory(draft, 'undo').text).toBe('A');
  for (let i = 1; i <= 100; i++) draft = changeDraft(note, draft, String(i), 3000 + i * 1000);
  expect(draft.redo).toEqual([]);
  expect(draft.undo.length).toBeLessThanOrEqual(50);
});

it('falls back to tab memory when storage is blocked and ignores invalid history', () => {
  const disk = storage();
  const full = { ...disk, setItem() { throw Error('Quota exceeded'); } };
  const store = draftStore('full', full);
  const draft = changeDraft(note, undefined, 'Ab');
  expect(store.write(draft)).toBe(false);
  expect(draftStore('full', full).read()).toEqual(draft);
  store.clear(draft);
  expect(draftStore('full', { ...disk, getItem: () => '{' }).read()).toBeUndefined();
  expect(draftStore('full', { ...disk, getItem: () => JSON.stringify({ ...draft, undo: 1}) }).read()).toBeUndefined();
});

it('editing a stale draft preserves its base revision', () => {
  const draft = changeDraft(note, undefined, 'edited');
  const changed = changeDraft({ ...note, revision: 3 }, draft, 'more');
  expect(changed.operationId).not.toBe(draft.operationId);
  expect(changed.baseRevision).toBe(2);
});

it('keeps recent undo and the latest text on disk if the full history exceeds quota', () => {
  const disk = storage();
  const limited = { ...disk, setItem(key: string, value: string) {
    if (JSON.parse(value).undo.length > 1) throw Error('Full');
    disk.setItem(key, value);
  } };
  const store = draftStore('owner', limited);
  const draft = changeDraft(note, changeDraft(note, undefined, 'longer'), 'latest');
  expect(store.write(draft)).toBe(true);
  expect(draftStore('owner', limited).read()).toMatchObject({ text: 'latest', undo: ['longer'] });
});

it('discarding or saving a stale draft cannot remove a newer edit in another tab', () => {
  const disk = storage();
  const store = draftStore('same', disk);
  const first = changeDraft(note, undefined, 'one');
  store.write(first);
  const next = changeDraft(note, first, 'two');
  draftStore('same', disk).write(next);
  expect(store.clear(first)).toEqual(next);
  expect(store.read()).toEqual(next);
});

it('keeps editor commands local and leaves composition, plain text and unrelated shortcuts alone', () => {
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    expect(editorCommand({ ...mod, key: 'z' })).toBe('undo');
    expect(editorCommand({ ...mod, shiftKey: true, key: 'Z' })).toBe('redo');
    expect(editorCommand({ ...mod, key: 'S' })).toBe('save');
    expect(editorCommand({ ...mod, key: 'Enter' })).toBe('save');
  }
  expect(editorCommand({ key: 'y', ctrlKey: true })).toBe('redo');
  expect(editorCommand({ key: 'Escape' })).toBe('exit');
  expect(editorCommand({ key: 'Escape', isComposing: true })).toBeUndefined();
  expect(editorCommand({ key: 'Enter' })).toBeUndefined();
  expect(editorCommand({ key: 'k', ctrlKey: true })).toBeUndefined();
});

it('undo separates deletions from insertions and edits at distant positions', () => {
  const first = changeDraft(note, undefined, 'Ab', 100);
  const second = changeDraft(note, first, 'XAb', 200);
  const deleted = changeDraft(note, second, 'XA', 300);
  expect(moveHistory(deleted, 'undo').text).toBe('XAb');
  expect(moveHistory(second, 'undo').text).toBe('Ab');
});

it('undo to the saved page hides draft actions, removes storage and allows session redo', () => {
  const disk = storage();
  const store = draftStore('clean', disk);
  const edited = changeDraft(note, undefined, 'Ab');
  expect(persistEdit(store, note, undefined, edited)).toBe(true);
  expect(store.read()?.text).toBe('Ab');
  const clean = moveHistory(edited, 'undo');
  expect(persistEdit(store, note, edited, clean)).toBe(false);
  expect(draftStore('clean', disk).read()).toBeUndefined();
  expect(moveHistory(clean, 'redo').text).toBe('Ab');
});
