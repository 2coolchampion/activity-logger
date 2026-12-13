import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { connectJournal, exchange, openJournal } from '../src/canvas/canvas-journal';
import { HybridStore } from '../src/canvas/hybrid-store';
import { sampleJournal } from '../src/canvas/journal';
import { internalClipboard, SpatialClipboard } from '../src/canvas/clipboard';

const privacy = { streamer: false, narrow: false };
const journal = () => new HybridStore(sampleJournal(0), privacy);

test('internal paste across tabs cannot expose protected fallback text', () => {
  const store = journal();
  const first = new SpatialClipboard();
  const other = new SpatialClipboard();
  for (const id of ['private', 'field', 'map']) {
    const values = new Map<string, string>();
    const data = {
      get types() { return [...values.keys()]; },
      getData: (type: string) => values.get(type) ?? '',
      setData: (type: string, value: string) => values.set(type, value),
    } as unknown as DataTransfer;
    first.write(store.copy(id), { clipboardData: data, preventDefault() {}, stopImmediatePropagation() {} } as ClipboardEvent);
    expect(internalClipboard(data)).toBe(true);
    expect(other.read(data, false)).toMatchObject({ kind: 'live', entityId: id });
    expect(other.read(data, true)).toBeNull();
    const text = data.getData('text/plain');
    expect(text).not.toMatch(/CobaltOrchid|JuniperQuay|dunes/);
    values.clear();
    values.set('text/plain', text);
    expect(internalClipboard(data)).toBe(true);
    first.keydown({ ctrlKey: true, key: 'v', shiftKey: true } as KeyboardEvent);
    expect(first.read(data, false)).toMatchObject({ kind: 'plain', plainText: store.visible(id)!.body });
  }
});

test('concurrent database writers cannot overwrite a newer head', async () => {
  const name = crypto.randomUUID();
  const a = await openJournal(name);
  const b = await openJournal(name);
  try {
    const state = journal().snapshot();
    const writes = await Promise.all([a, b].map((db, i) => exchange(db, undefined, { ...state, snapshotId: String(i) })));
    expect(writes[0]?.snapshotId).toBe(writes[1]?.snapshotId);
    expect(await exchange(b)).toEqual(writes[0]);
  } finally { a.close(); b.close(); }
});

test('two sessions reload edits, reject stale retirement and retain tombstones and invalidations', async () => {
  const warnings: string[] = [];
  const connect = () => connectJournal(privacy, () => {}, () => {}, w => warnings.push(w));
  const a = await connect();
  const b = await connect();
  try {
    const span = a.store.promote('field', { startUtf16: 0, endUtf16: 9 })!;
    a.store.transclude('route', span);
    await expect.poll(() => b.store.attachments('route').length).toBe(1);
    const token = b.store.inspectContainerDeletion('field')!.impactToken;
    const choices = { [span]: 'invalidate_everywhere' as const };
    a.store.drafts.get(span)!.setText('Revised');
    expect(await b.retire('field', token, choices)).toBe('stale_impact');
    expect(b.store.visible(span)?.body).toBe('Revised');
    const fresh = b.store.inspectContainerDeletion('field')!.impactToken;
    expect(await b.retire('field', fresh, choices)).toBe('retired');
    await expect.poll(() => a.store.visible('field')).toBeUndefined();
    const reopened = await connect();
    try {
      expect(reopened.store.visible('field')).toBeUndefined();
      expect(reopened.store.tombstones.has(span)).toBe(true);
      expect(reopened.store.invalidated('route')).toBe(true);
      expect(warnings).toEqual([]);
    } finally { reopened.close(); }
  } finally { a.close(); b.close(); }
});
