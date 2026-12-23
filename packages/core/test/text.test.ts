import { LoroDoc, UndoManager } from 'loro-crdt';
import { TextDocument } from '../src/index.ts';
import { expect, it } from 'vitest';
import {
  sliceByUnicode, sliceByUtf16, unicodeToUtf16Offset, utf16ToUnicodeOffset,
  utf16ToUtf8Offset, utf8ToUtf16Offset,
} from '../src/text/contract.ts';

const samples = ['', 'ASCII', 'čćžšđČĆŽŠĐ', 'e\u0301', '🚀', '👨‍👩‍👧‍👦', 'a🚀če\u0301👨‍👩‍👧‍👦!'];
it.each(samples)('round trips every boundary and slice of %j', text => {
  const points = [...text];
  const units = new Set<number>(), bytes = new Set<number>();
  for (let i = 0; i <= points.length; i++) {
    const prefix = points.slice(0, i).join('');
    const u = prefix.length, b = Buffer.byteLength(prefix);
    units.add(u);
    bytes.add(b);
    expect(utf16ToUnicodeOffset(text, u)).toBe(i);
    expect(unicodeToUtf16Offset(text, i)).toBe(u);
    expect(utf16ToUtf8Offset(text, u)).toBe(b);
    expect(utf8ToUtf16Offset(text, b)).toBe(u);
    for (let j = i; j <= points.length; j++) {
      const part = points.slice(i, j).join('');
      expect(sliceByUnicode(text, i, j)).toBe(part);
      expect(sliceByUtf16(text, u, u + part.length)).toBe(part);
    }
  }
  for (let i = -1; i <= Buffer.byteLength(text) + 1; i++) {
    if (!units.has(i)) expect(() => utf16ToUnicodeOffset(text, i)).toThrow(RangeError);
    if (!bytes.has(i)) expect(() => utf8ToUtf16Offset(text, i)).toThrow(RangeError);
  }
});

function anchoredText(doc: TextDocument) {
  const { plainText, spans } = doc.project();
  return spans.map(span => plainText.slice(span.startUtf16, span.endUtf16));
}

function promote(doc: TextDocument, start: number, char: string, spanId = 'x') {
  doc.promote({ startUtf16: start, endUtf16: start + char.length, spanId });
}

it.each(['X', 'č', '🚀', '\u0301', '👨‍👩‍👧‍👦'])('anchors %j through adjacent edits and replay', char => {
  const a = new TextDocument();
  a.replace(0, 0, '🚀' + char + 'đ');
  const snapshot = a.exportSnapshot();
  const version = a.version();
  promote(a, 2, char);
  a.replace(2, 2, 'e\u0301');
  a.replace(4 + char.length, 4 + char.length, '🚀');
  a.replace(0, 2, '');
  a.replace(2 + char.length, a.text.length, '');
  const replay = new TextDocument(snapshot);
  replay.applyUpdate(a.exportUpdate(version));
  for (const doc of [a, replay, new TextDocument(a.exportSnapshot())]) {
    expect(doc.text).toBe('e\u0301' + char);
    expect(doc.project().spans).toEqual([{
      spanId: 'x', startUtf16: 2, endUtf16: 2 + char.length,
      startUnicode: 2, endUnicode: 2 + [...char].length,
    }]);
  }
});

it.each([true, false])('converges around a promotion already shared=%s', shared => {
  const a = new TextDocument();
  a.replace(0, 0, '🚀Xč');
  if (shared) promote(a, 2, 'X');
  const base = a.version();
  const b = new TextDocument(a.exportSnapshot()), c = new TextDocument(a.exportSnapshot());
  if (!shared) promote(a, 2, 'X');
  b.replace(2, 2, '👨‍👩‍👧‍👦');
  c.replace(3, 3, '\u0301🚀');
  const peers = [a, b, c];
  const updates = peers.map(peer => peer.exportUpdate(base));
  for (const peer of peers) {
    for (const update of updates.reverse()) peer.applyUpdate(update);
    expect(peer.text).toBe('🚀👨‍👩‍👧‍👦X\u0301🚀č');
    expect(anchoredText(peer)).toEqual(['X']);
    expect(new TextDocument(peer.exportSnapshot()).project()).toEqual(a.project());
  }
});

it('does not shift a deleted span onto a neighbor and restores it on undo', () => {
  const doc = new TextDocument();
  doc.replace(0, 0, 'a🚀b');
  promote(doc, 1, '🚀');
  doc.replace(1, 3, '');
  expect(doc.project().spans).toEqual([]);
  expect(doc.undo()).toBe(true);
  expect(anchoredText(doc)).toEqual(['🚀']);
});

it('restores only the anchored characters when undo also restores neighbors', () => {
  const doc = new TextDocument();
  doc.replace(0, 0, 'aXYZb');
  promote(doc, 1, 'XYZ');
  doc.replace(0, 5, '');
  expect(doc.undo()).toBe(true);
  expect(anchoredText(doc)).toEqual(['XYZ']);
});

it.each([1, 2, 3])('isolates undo and redo across %i peers', count => {
  const peers = Array.from({ length: count }, () => new TextDocument());
  expect(new Set(peers.map(p => p.peerId)).size).toBe(count);
  function sync(editor: TextDocument, change: () => void) {
    const version = editor.version();
    change();
    for (const peer of peers) if (peer !== editor) peer.applyUpdate(editor.exportUpdate(version));
  }
  peers.forEach((peer, i) => sync(peer, () => peer.replace(i, i, String(i))));
  const all = '012'.slice(0, count);
  peers.forEach((peer, i) => {
    sync(peer, () => expect(peer.undo()).toBe(true));
    for (const p of peers) expect(p.text).toBe(all.replace(String(i), ''));
    const other = peers[(i + 1) % count]!;
    if (other !== peer) sync(other, () => other.replace(0, 0, '!'));
    sync(peer, () => expect(peer.redo()).toBe(true));
    for (const p of peers) expect(p.text.replace('!', '')).toBe(all);
    if (other !== peer) {
      expect(peer.text).toContain('!');
      sync(other, () => expect(other.undo()).toBe(true));
    }
  });
});

it('preserves independent overlapping anchors in document order', () => {
  const doc = new TextDocument();
  doc.replace(0, 0, '🚀abcdef');
  promote(doc, 2, 'abc', 'b');
  promote(doc, 2, 'abc', 'a');
  promote(doc, 4, 'cde', 'c');
  promote(doc, 7, 'f', 'd');
  expect(doc.project().spans.map(s => s.spanId)).toEqual(['a', 'b', 'c', 'd']);
  expect(anchoredText(doc)).toEqual(['abc', 'abc', 'cde', 'f']);
});

it('rejects conflicting peer promotions under a reused ID', () => {
  const a = new TextDocument();
  a.replace(0, 0, 'Xy');
  const b = new TextDocument(a.exportSnapshot());
  promote(a, 0, 'X');
  promote(b, 1, 'y');
  expect(() => {
    a.applyUpdate(b.exportSnapshot());
    a.project();
  }).toThrow(/conflict/i);
});

it.each([1, 2])('deleting and undoing after a concurrent insertion at %i leaves neighbors alone', at => {
  for (let i = 0; i < 12; i++) {
    const a = new TextDocument();
    a.replace(0, 0, 'aXb');
    const b = new TextDocument(a.exportSnapshot());
    promote(a, 1, 'X');
    b.replace(at, at, '!');
    a.applyUpdate(b.exportSnapshot());
    const start = a.text.indexOf('X');
    a.replace(start, start + 1, '');
    expect(a.project().spans).toEqual([]);
    expect(a.undo()).toBe(true);
    const restored = new TextDocument(a.exportSnapshot());
    expect(anchoredText(restored)).toEqual(['X']);
    expect(a.redo()).toBe(true);
    expect(a.project().spans).toEqual([]);
  }
});

it.each(['🚀', 'č', '\u0301'])('keeps a sole %j at both document boundaries after restore and each incremental update', char => {
  const a = new TextDocument();
  a.replace(0, 0, char);
  promote(a, 0, char);
  const b = new TextDocument(a.exportSnapshot());
  const replay = new TextDocument(b.exportSnapshot());
  for (const [start, end, insert] of [
    [0, 0, '🚀'],
    [2 + char.length, 2 + char.length, '\u0301'],
    [0, 2, ''],
    [char.length, char.length + 1, ''],
  ] as const) {
    const version = b.version();
    b.replace(start, end, insert);
    const update = b.exportUpdate(version);
    for (const doc of [a, replay]) {
      doc.applyUpdate(update);
      expect(anchoredText(doc)).toEqual([char]);
      expect(doc.project()).toEqual(b.project());
    }
  }
});

it('does not group consecutive edits or undo a remote promotion', () => {
  const a = new TextDocument();
  a.replace(0, 0, 'A');
  a.replace(1, 1, 'B');
  const b = new TextDocument(a.exportSnapshot());
  promote(b, 0, 'A');
  a.applyUpdate(b.exportSnapshot());
  expect(a.undo()).toBe(true);
  expect(a.text).toBe('A');
  expect(anchoredText(a)).toEqual(['A']);
  expect(a.redo()).toBe(true);
  expect(a.text).toBe('AB');
  expect(anchoredText(a)).toEqual(['A']);
});

it.each([
  ['aXb', 1, 2, ''],
  ['aXYZb', 1, 3, ''],
  ['aXYZb', 2, 4, ''],
  ['aXYZb', 2, 3, ''],
  ['a🚀b', 1, 3, 'ok'],
] as const)('restores a concurrent span in %s after undoing replacement [%i, %i)', (text, start, end, insert) => {
  const a = new TextDocument();
  a.replace(0, 0, text);
  const base = a.version();
  const b = new TextDocument(a.exportSnapshot());
  a.replace(start, end, insert);
  promote(b, 1, text.slice(1, -1));
  a.applyUpdate(b.exportUpdate(base));
  expect(a.undo()).toBe(true);
  b.applyUpdate(a.exportUpdate(base));
  for (const peer of [a, b, new TextDocument(a.exportSnapshot())]) {
    expect(peer.text).toBe(text);
    expect(anchoredText(peer)).toEqual([text.slice(1, -1)]);
  }
  expect(a.redo()).toBe(true);
  expect(a.undo()).toBe(true);
  expect(anchoredText(a)).toEqual([text.slice(1, -1)]);
});

it('restores a concurrent span across successive deletion undos', () => {
  const a = new TextDocument();
  a.replace(0, 0, 'aXYZb');
  const b = new TextDocument(a.exportSnapshot());
  a.replace(1, 2, '');
  a.replace(1, 3, '');
  promote(b, 1, 'XYZ');
  a.applyUpdate(b.exportSnapshot());
  for (const text of ['aYZb', 'aXYZb']) {
    expect(a.undo()).toBe(true);
    expect(a.text).toBe(text);
    expect(anchoredText(a)).toEqual([text.slice(1, -1)]);
  }
});

it('keeps a later neighbor outside the restored span', () => {
  const a = new TextDocument();
  a.replace(0, 0, 'aXb');
  const b = new TextDocument(a.exportSnapshot());
  a.replace(1, 2, '');
  promote(b, 1, 'X');
  a.applyUpdate(b.exportSnapshot());
  expect(a.undo()).toBe(true);
  a.replace(0, 1, '');
  expect(a.undo()).toBe(true);
  expect(anchoredText(a)).toEqual(['X']);
});

it.each([1n, 18446744073709551614n])('detects offline deletion and undo across promotion snapshots, peer %s', peer => {
  const owner = new TextDocument();
  owner.replace(0, 0, 'aΩb');
  const offline = new LoroDoc();
  offline.setPeerId(peer);
  offline.import(owner.exportSnapshot());
  const text = offline.getText('content');
  const undo = new UndoManager(offline, { mergeInterval: 0 });
  const base = offline.version();
  text.delete(1, 1);
  offline.commit();
  const deletion = offline.export({ mode: 'update', from: base });
  const deleted = offline.version();
  expect(undo.undo()).toBe(true);
  const restoration = offline.export({ mode: 'update', from: deleted });
  promote(owner, 1, 'Ω');
  const informed = new TextDocument(owner.exportSnapshot());
  const version = informed.version();
  informed.replace(1, 2, '');
  expect(informed.changesFollow(version)).toBe(true);
  informed.dispose();
  const server = new TextDocument(owner.exportSnapshot());
  const promoted = server.version();
  server.applyUpdate(deletion);
  expect(server.changesFollow(promoted)).toBe(false);
  const restored = new TextDocument(server.exportSnapshot());
  restored.applyUpdate(restoration);
  expect(restored.changesFollow(promoted)).toBe(false);
  expect(restored.text).toBe('aΩb');
  for (const resource of [base, deleted, undo, text, offline]) resource.free();
  for (const doc of [owner, server, restored]) doc.dispose();
});
