import { afterEach, expect, test, vi } from 'vitest';
import { changeDraft, discardDraft, moveHistory, resumeDraft } from '../src/entity/drafts';

const entity = { id: 'one', plain_text: '', revision: 0 };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('typing groups undo, preserves redo across saves and clears it on new input', () => {
  const { draft } = resumeDraft(entity, vi.fn());
  const first = changeDraft(draft, 'A', 100);
  const second = changeDraft(first, 'AB', 120);
  const third = changeDraft(second, 'xAB', 130);
  const undo = moveHistory(third, 'undo');
  expect(undo.text).toBe('AB');
  expect(moveHistory(undo, 'undo').text).toBe('');
  expect(moveHistory(undo, 'redo').text).toBe('xAB');
  expect(changeDraft(undo, 'C').redo).toEqual([]);
});

test('discard cancels autosave and makes the unmount flush inert', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const session = resumeDraft(entity, vi.fn());
  session.edit(changeDraft(session.draft, 'unsaved'));
  discardDraft(entity.id);
  expect(vi.getTimerCount()).toBe(0);
  await session.flush();
  expect(fetch).not.toHaveBeenCalled();
  expect(resumeDraft(entity, vi.fn()).draft.text).toBe('');
});

test('only clean drafts adopt newer text and its save revision', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ plain_text: 'mine', revision: 3 }));
  vi.stubGlobal('fetch', fetch);
  const session = resumeDraft(entity, vi.fn());
  session.sync({ ...entity, plain_text: 'new', revision: 2 });
  session.sync(entity);
  expect(session.draft.text).toBe('new');
  session.edit(changeDraft(session.draft, 'mine'));
  session.sync({ ...entity, plain_text: 'other', revision: 3 });
  await session.flush();
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ plain_text: 'mine', expected_revision: 2 });
});

test('debounces from revision zero and serializes clearing while saving', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ plain_text: '', revision: 2 }));
  vi.stubGlobal('fetch', fetch);
  const session = resumeDraft(entity, vi.fn());
  session.edit(changeDraft(session.draft, 'ab'));
  await vi.advanceTimersByTimeAsync(399);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  session.edit(changeDraft(session.draft, ''));
  await session.flush();
  expect(fetch).toHaveBeenCalledOnce();
  first.resolve(Response.json({ plain_text: 'ab', revision: 1 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
    { plain_text: 'ab', expected_revision: 0 }, { plain_text: '', expected_revision: 1 },
  ]);
  expect(moveHistory(session.draft, 'undo').text).toBe('ab');
});

test.each(['overwrite', 'reload'])('conflicts survive switching, block retries and allow %s', async mode => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'Revision mismatch' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ plain_text: mode === 'overwrite' ? 'mine' : 'theirs', revision: 3 }));
  vi.stubGlobal('fetch', fetch);
  const session = resumeDraft(entity, vi.fn());
  session.edit(changeDraft(session.draft, 'mine'));
  await session.flush();
  expect(session.conflict).toBe(true);
  expect(resumeDraft(entity, vi.fn())).toBe(session);
  await session.flush();
  await vi.runAllTimersAsync();
  expect(fetch).toHaveBeenCalledOnce();
  if (mode === 'overwrite') {
    await session.flush('overwrite');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ plain_text: 'mine' });
  } else {
    await session.reload();
    expect(session.draft.text).toBe('theirs');
  }
  expect(session.error).toBe('');
});
