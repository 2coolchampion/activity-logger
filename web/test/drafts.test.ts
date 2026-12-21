import { restoreWorkspace } from '../src/library/cache';
import { workspacePartition } from '../src/workspace/documents';
import { editorCommand } from '../src/library/InlineEditor';
import { describe, expect, it } from 'vitest';
import { persistEdit, draftStore, changeDraft, moveHistory, snapshot } from '../src/library/drafts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LibraryItem } from '@activity-logger/core';
import type { Library } from '../src/library/LibraryGate';
import { SourceContent } from '../src/library/SourceContent';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
const note = { text: 'A', revision: 2, source_id: 'note', captured_at: '2026-01-01T00:00:00Z' };
describe('inline text drafts', () => {
  it('persists typing across restarts with its original revision, isolated by source and account', () => {
    const disk = storage();
    const store = draftStore('one', note, disk);
    const draft = changeDraft(note, undefined, 'Ab', 1000);
    expect(store.write(draft)).toBe(true);
    expect(draftStore('one', { ...note, revision: 3}, disk).read()).toMatchObject({
      sourceId: 'note', baseRevision: 2, text: 'Ab', updatedAt: 1000,
    });
    expect(draftStore('two', note, disk).read()).toBeUndefined();
    expect(draftStore('one', { ...note, source_id: 'other'}, disk).read()).toBeUndefined();
    store.clear(draft);
    expect(store.read()).toBeUndefined();
  });
});

it('coalesces typing, persists redo, drops redo on edits and bounds history', () => {
  const disk = storage();
  const store = draftStore('one', note, disk);
  let draft = changeDraft(note, undefined, 'Ab', 1000);
  draft = changeDraft(note, draft, 'Abc', 1100);
  draft = changeDraft(note, draft, 'Abcd', 2200);
  draft = moveHistory(draft, 'undo');
  expect(draft.text).toBe('Abc');
  store.write(draft);
  expect(moveHistory(draftStore('one', note, disk).read()!, 'redo').text).toBe('Abcd');
  expect(moveHistory(draft, 'undo').text).toBe('A');
  for (let i = 1; i <= 100; i++) draft = changeDraft(note, draft, String(i), 3000 + i * 1000);
  expect(draft.redo).toEqual([]);
  expect(draft.undo.length).toBeLessThanOrEqual(50);
});

it('falls back to tab memory when storage is blocked and ignores invalid history', () => {
  const disk = storage();
  const full = { ...disk, setItem() { throw Error('Quota exceeded'); } };
  const store = draftStore('full', note, full);
  const draft = changeDraft(note, undefined, 'Ab');
  expect(store.write(draft)).toBe(false);
  expect(draftStore('full', note, full).read()).toEqual(draft);
  store.clear(draft);
  expect(draftStore('full', note, { ...disk, getItem: () => '{' }).read()).toBeUndefined();
  expect(draftStore('full', note, { ...disk, getItem: () => JSON.stringify({ ...draft, undo: 1}) }).read()).toBeUndefined();
});

it('retries the same snapshot until edited and never advances its revision on refresh', () => {
  const store = draftStore('one', note, storage());
  const draft = changeDraft(note, undefined, 'edited');
  store.write(draft);
  const request = snapshot(note, draft);
  expect(request).toMatchObject({ source_id: 'note', captured_at: note.captured_at, base_revision: 2, text: 'edited' });
  const newer = { ...note, revision: 3 };
  expect(snapshot(newer, store.read()!)).toEqual(request);
  const changed = snapshot(newer, changeDraft(newer, draft, 'more'));
  expect(changed.source_version).not.toBe(request.source_version);
  expect(changed.operation_id).not.toBe(request.operation_id);
  expect(changed.base_revision).toBe(2);
});

it('offers direct editing on writable center text only, even when the title is the whole note', () => {
  function card(kind: LibraryItem['kind'], center = true, masked = false, actions = ['import_text']) {
    const item: LibraryItem = { ...note, source_id: 'quick-a', entity_id: 'one', status: 'ready', source_ids: [], kind };
    const library = { session: '["account",1]', actions, byId: new Map() } as Library;
    return renderToStaticMarkup(createElement(SourceContent, { library, item, center, masked, open() {}, filter() {} }));
  }
  expect(card('text')).toContain('Edit note');
  expect(card('text', false)).not.toContain('Edit note');
  expect(card('text', true, true)).not.toContain('Edit note');
  expect(card('text', true, false, [])).not.toContain('Edit note');
  for (const kind of ['turn', 'idea', 'conversation', 'image', 'voice'] as const)
    expect(card(kind)).not.toContain('Edit note');
});

it('keeps recent undo and the latest text on disk if the full history exceeds quota', () => {
  const disk = storage();
  const limited = { ...disk, setItem(key: string, value: string) {
    if (JSON.parse(value).undo.length > 1) throw Error('Full');
    disk.setItem(key, value);
  } };
  const store = draftStore('owner', note, limited);
  const draft = changeDraft(note, changeDraft(note, undefined, 'longer'), 'latest');
  expect(store.write(draft)).toBe(true);
  expect(draftStore('owner', note, limited).read()).toMatchObject({ text: 'latest', undo: ['longer'] });
});

it('discarding or saving a stale draft cannot remove a newer edit in another tab', () => {
  const disk = storage();
  const store = draftStore('same', note, disk);
  const first = changeDraft(note, undefined, 'one');
  store.write(first);
  const next = changeDraft(note, first, 'two');
  draftStore('same', note, disk).write(next);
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

it('an offline device can only continue drafting with a matching validated grant', () => {
  function cached(owner: string, actions: string[]) {
    return restoreWorkspace({ session: 'owner', expires: Date.now() + 10000, items: [], history: [],
      workspace: { partition: workspacePartition(owner, actions), status: 'empty', records: [], diagnostics: [] } });
  }
  expect(cached('owner', ['source_list', 'import_text']).canDraftText).toBe(true);
  expect(cached('owner', ['source_list']).canDraftText).toBe(false);
  expect(cached('other', ['source_list', 'import_text']).canDraftText).toBeUndefined();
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
  const store = draftStore('clean', note, disk);
  const edited = changeDraft(note, undefined, 'Ab');
  expect(persistEdit(store, note, undefined, edited)).toBe(true);
  expect(store.read()?.text).toBe('Ab');
  const clean = moveHistory(edited, 'undo');
  expect(persistEdit(store, note, edited, clean)).toBe(false);
  expect(draftStore('clean', note, disk).read()).toBeUndefined();
  expect(moveHistory(clean, 'redo').text).toBe('Ab');
});
