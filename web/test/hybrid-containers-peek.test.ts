import { expect, test } from 'vitest';
import { HybridStore } from '../src/canvas/hybrid-store';
import { decodeClipboard, type CanvasPasteTarget } from '../src/canvas/clipboard';
import { peekPath } from '../src/canvas/PeekStack';
import { navigate, initialState, sampleJournal } from '../src/canvas/journal';

const full = { streamer: false, narrow: false };
const journal = () => new HybridStore(sampleJournal(0), full);
const first = { startUtf16: 0, endUtf16: 9 };
const meeting = { startUtf16: 40, endUtf16: 51 };
const targets: CanvasPasteTarget[] = [
  { kind: 'collapsed', entityId: 'route' }, { kind: 'center', entityId: 'light' },
  { kind: 'peek', entityId: 'kit' }, { kind: 'input', entityId: 'counter', input: 'pin' },
];

test.each(targets)('live and plain spatial clipboard at $kind', target => {
  const store = journal();
  const span = store.promote('field', first)!;
  const raw = store.copy(span)!;
  expect(decodeClipboard('ordinary text', false, false)).toBeNull();
  expect(decodeClipboard(raw, false, true)).toMatchObject({ kind: 'live', entityId: span });
  for (const shift of [false, true]) expect(store.paste(target, decodeClipboard(raw, shift, false)!).ok).toBe(true);
  const [live, plain] = store.attachments(target.entityId);
  expect(live.input).toBe(target.kind === 'input' ? 'pin' : undefined);
  expect(live.target).toBe(span);
  store.drafts.get(span)!.setText('Updated');
  expect(store.visible('field')?.body).toMatch(/^Updated ferry/);
  expect(store.visible(live.target)?.body).toBe('Updated');
  expect(store.visible(plain.target)?.body).toBe('The first');
  store.fork(live.id);
  store.drafts.get('field')!.edit(stream => stream.replace(0, 7, 'Later'));
  expect(store.visible(span)?.body).toBe('Later');
  const fork = store.attachments(target.entityId)[1];
  expect(store.visible(fork.target)?.body).toBe('Updated');
  store.drafts.get(fork.target)!.setText('Independent');
  expect(store.visible(span)?.body).toBe('Later');
  expect(store.backlinks(span)).toEqual([]);
});

test('lazy promotion, forwarding, repeated references, child cross-links and active-path cycles', () => {
  const store = journal();
  const linked = store.linkRange('route', 'field', first);
  expect(linked.ok).toBe(true);
  const [id] = store.owned('field');
  expect(store.transclude('kit', 'route')).toEqual({ ok: true, entityId: id });
  expect(store.transclude('kit', 'route')).toEqual({ ok: true, entityId: id });
  expect(store.attachments('kit')).toHaveLength(2);
  expect(store.linkRange('field', 'route', first).ok).toBe(true);
  expect(store.backlinks('field')).toEqual(['route', 'kit']);
  expect(store.transclude('light', 'map').ok).toBe(true);
  for (const [a, b] of [['map', 'light'], ['light', 'light']])
    expect(store.transclude(a, b)).toEqual({ ok: false, code: 'recursive_container_cycle' });
});

test('recursive Peek path, breadcrumbs, eviction and promotion', () => {
  const path = ['field', 'route', 'private', 'counter'].reduce<string[]>((p, open) => peekPath(p, { open }), []);
  expect(peekPath(path, 'escape')).toEqual(path.slice(0, 3));
  expect(peekPath(path, { depth: 1 })).toEqual(['field']);
  expect(peekPath(path, { allowed: id => id !== 'private' })).toEqual(['field', 'route']);
  const pair = navigate(initialState, { type: 'promote', id: 'light' });
  expect(navigate(pair, { type: 'promote', id: path.at(-1)! }).focusIds).toEqual(['light', 'counter']);
  expect(peekPath(path, 'promote')).toEqual([]);
});

test.each(['streamer', 'narrow'] as const)('%s blocks retirement, clipboard, secret Peeks and backlink oracles', key => {
  const store = journal();
  const id = store.promote('field', meeting)!;
  expect(store.visible(id)?.body).toBe('JuniperQuay');
  const records = ['field', 'private', id].map(source => store.copy(source)!);
  store.transclude('route', id);
  store.transclude('private', 'kit');
  store.transclude('map', 'kit');
  const token = store.inspectContainerDeletion('field')!.impactToken;
  store.restrict({ ...full, [key]: true });
  for (const raw of records) for (const shift of [true, false]) expect(decodeClipboard(raw, shift, true)).toBeNull();
  expect(store.copy(id)).toBeNull();
  expect(store.copy('field')).toBeNull();
  expect(store.visible(id)).toBeUndefined();
  expect(store.visible('field')?.body).toContain('[REDACTED]');
  expect(store.attachments('route')).toEqual([]);
  expect(store.backlinks('kit')).toEqual(key === 'narrow' ? [] : ['map']);
  expect(store.backlinks('field')).toEqual([]);
  expect(store.inspectContainerDeletion('field')).toBeUndefined();
  expect(store.commitContainerRetirement('field', token, {})).toBe('unavailable');
  expect(store.tombstones.size).toBe(0);
});

test('inspection without commit is harmless, insert and remove each stale the report, mixed retirement detaches streams', () => {
  const store = journal();
  const keep = store.promote('field', meeting)!;
  const drop = store.promote('field', first)!;
  store.transclude('route', keep);
  store.transclude('light', drop);
  const choices = { [keep]: 'keep_standalone', [drop]: 'invalidate_everywhere' } as const;
  const inspect = () => store.inspectContainerDeletion('field')!;
  const commit = (token: string) => store.commitContainerRetirement('field', token, choices);
  const report = inspect();
  expect(inspect()).toEqual(report);
  expect(store.commitContainerRetirement('field', report.impactToken, {})).toBe('missing_decision');
  store.transclude('kit', drop);
  expect(commit(report.impactToken)).toBe('stale_impact');
  const added = inspect();
  store.remove(store.attachments('kit')[0].id);
  expect(commit(added.impactToken)).toBe('stale_impact');
  expect(commit(report.impactToken)).toBe('stale_impact');
  expect(store.visible('field')?.body).toContain('wide lens');
  store.transclude('kit', drop);
  expect(commit(inspect().impactToken)).toBe('retired');
  expect(store.anchors.size).toBe(0);
  expect(store.drafts.has('field')).toBe(false);
  expect(store.tombstones.has(drop)).toBe(true);
  expect(store.invalidated('light')).toBe(true);
  expect(store.invalidated('kit')).toBe(true);
  expect(store.attachments('route')[0].target).toBe(keep);
  expect(store.visible(keep)?.body).toBe('JuniperQuay');
  expect(store.drafts.get(keep)?.source.spans?.[0].isSecret).toBe(true);
  store.drafts.get(keep)!.setText('New secret');
  store.restrict({ ...full, streamer: true });
  expect(store.attachments('route')).toEqual([]);
  expect(JSON.stringify(store.project([]))).not.toMatch(/JuniperQuay|New secret|wide lens/);
});

test('two mounted Loro replicas exchange edits and preserve selection-independent local undo', () => {
  const store = journal();
  const draft = store.drafts.get('field')!;
  const center = draft.open();
  const peek = draft.open();
  const toCenter = (bytes: Uint8Array) => center.applyUpdate(bytes);
  const toPeek = (bytes: Uint8Array) => peek.applyUpdate(bytes);
  draft.listeners.add(toCenter);
  draft.listeners.add(toPeek);
  try {
    const id = store.promote('field', first)!;
    expect(center.project().spans.some(s => s.spanId === id)).toBe(true);
    let version = peek.version();
    peek.replace(0, 0, '🚀 ');
    draft.publish(peek, peek.exportUpdate(version), toPeek);
    expect(center.text).toBe(peek.text);
    expect(store.visible(id)?.body).toBe('The first');
    store.drafts.get(id)!.setText('The first shared');
    expect(center.text).toMatch(/^🚀 The first shared ferry/);
    expect(peek.text).toBe(center.text);
    version = peek.version();
    expect(peek.undo()).toBe(true);
    draft.publish(peek, peek.exportUpdate(version), toPeek);
    expect(center.text).toMatch(/^The first shared ferry/);
    expect(store.visible(id)?.body).toBe('The first shared');
  } finally {
    center.dispose();
    peek.dispose();
  }
});

test('partial promotion, snapshot, fork and detached stream retain clipped private ranges', () => {
  const store = journal();
  const id = store.promote('field', { startUtf16: 32, endUtf16: 58 })!;
  store.transclude('route', id);
  store.transclude('kit', id);
  store.fork(store.attachments('kit')[0].id);
  store.paste(targets[1], decodeClipboard(store.copy(id)!, true, false)!);
  const report = store.inspectContainerDeletion('field')!;
  store.commitContainerRetirement('field', report.impactToken, { [id]: 'keep_standalone' });
  store.drafts.get(id)!.edit(stream => stream.replace(8, 19, 'Protected'));
  store.restrict({ streamer: true, narrow: false });
  for (const consumer of ['kit', 'light', 'route']) {
    const item = store.attachments(consumer)[0];
    expect(store.visible(item.target)?.body).toBe('Meet at [REDACTED] before');
    expect(store.copy(item.target)).toBeNull();
  }
});

test('replacing a private span through a Peek protects both the owner and subsequent plain copies', () => {
  const store = journal();
  const id = store.promote('field', meeting)!;
  store.drafts.get(id)!.setText('Updated secret');
  expect(store.visible('field')?.body).toContain('Meet at Updated secret before');
  const snapshot = decodeClipboard(store.copy(id)!, true, false);
  expect(snapshot).toMatchObject({ isSecret: true, markers: [{ startUtf16: 0, endUtf16: 14, isSecret: true }] });
  store.restrict({ streamer: false, narrow: true });
  expect(store.visible('field')?.body).toContain('Meet at [REDACTED] before');
  expect(store.visible(id)).toBeUndefined();
});

test('overlapping projections inherit the full edited secret before redaction', () => {
  const store = journal();
  const outer = store.promote('field', { startUtf16: 32, endUtf16: 58 })!;
  const inner = store.promote('field', meeting)!;
  store.drafts.get(inner)!.setText('JuniperQuayPRIVATE');
  store.restrict({ ...full, streamer: true });
  expect(store.visible(outer)?.body).toBe('Meet at [REDACTED] before');
});

test('an inspection expires on source edits and owned edits even when text is restored', () => {
  const store = journal();
  const span = store.promote('field', first)!;
  for (const id of ['field', span]) {
    const token = store.inspectContainerDeletion('field')!.impactToken;
    const draft = store.drafts.get(id)!;
    const before = draft.source.body;
    draft.setText(before + '!');
    draft.setText(before);
    expect(store.commitContainerRetirement('field', token, {})).toBe('stale_impact');
  }
});

test.each([['private', 'streamer'], ['map', 'narrow']] as const)(
  'canonical forwarding through %s retains path policy across multiple hops', (via, key) => {
    const store = journal();
    store.transclude(via, 'kit');
    store.transclude('route', via);
    store.transclude('light', 'route');
    expect(store.attachments('light')[0].target).toBe('kit');
    store.restrict({ ...full, [key]: true });
    expect(store.visible('kit')).toBeDefined();
    expect(store.attachments('light')).toEqual([]);
    expect(store.attachments('route')).toEqual([]);
    expect(store.backlinks('kit')).toEqual([]);
    store.restrict(full);
    expect(store.backlinks('kit')).toEqual([via, 'route', 'light']);
  });

test.each(['center', 'peek'] as const)('%s inserts at selection start and remaps through edits and forks', kind => {
  const store = journal();
  const selection = { startUtf16: 5, endUtf16: 9 };
  for (const shift of [false, true]) {
    const payload = decodeClipboard(store.copy('kit')!, shift, false)!;
    store.paste({ kind, entityId: 'field', selection }, payload);
  }
  const offsets = () => store.attachments('field').map(l => l.offset);
  expect(offsets()).toEqual([5, 5]);
  const draft = store.drafts.get('field')!;
  draft.edit(s => s.replace(0, 0, '🚀\n'));
  expect(offsets()).toEqual([8, 8]);
  store.fork(store.attachments('field')[0].id);
  draft.edit(s => s.replace(3, 10, 'x'));
  expect(offsets()).toEqual([4, 4]);
});

test('divergent edits at the same numeric revision cannot reuse confirmation', () => {
  const a = journal(), b = journal();
  a.drafts.get('field')!.setText('first edit');
  b.drafts.get('field')!.setText('second edit');
  const token = a.inspectContainerDeletion('field')!.impactToken;
  expect(b.commitContainerRetirement('field', token, {})).toBe('stale_impact');
});
