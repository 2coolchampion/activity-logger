import { LoroDoc, UndoManager } from 'loro-crdt';
import { Pool } from 'pg';
import {
  ensureStep0ProjectionSchema, persistAcceptedState, readProjectedStream, rebuildProjectionFromStoredSnapshot,
} from '../src/postgres-projection.ts';

import { loroEngine as engine, redactProjection, type TextStreamDocument } from '../src/index.ts';

import { expect, it } from 'vitest';
import {
  sliceByUnicode, sliceByUtf16, unicodeToUtf16Offset, utf16ToUnicodeOffset,
  utf16ToUtf8Offset, utf8ToUtf16Offset,
} from '../src/contract.ts';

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

function promote(doc: TextStreamDocument, start: number, char: string, spanId = 'x', isSecret = true) {
  doc.promote({ startUtf16: start, endUtf16: start + char.length, spanId, isSecret });
}

it.each(['X', 'č', '🚀', '\u0301', '👨‍👩‍👧‍👦'])('anchors %j through adjacent edits and replay', char => {
  const a = engine.create();
  a.replace(0, 0, '🚀' + char + 'đ');
  const snapshot = a.exportSnapshot();
  const version = a.version();
  promote(a, 2, char);
  a.replace(2, 2, 'e\u0301');
  a.replace(4 + char.length, 4 + char.length, '🚀');
  a.replace(0, 2, '');
  a.replace(2 + char.length, a.text.length, '');
  const replay = engine.create(snapshot);
  replay.applyUpdate(a.exportUpdate(version));
  for (const doc of [a, replay, engine.create(a.exportSnapshot())]) {
    expect(doc.text).toBe('e\u0301' + char);
    expect(doc.project().spans).toEqual([{
      spanId: 'x', label: '#secret', isSecret: true, startUtf16: 2, endUtf16: 2 + char.length,
      startUnicode: 2, endUnicode: 2 + [...char].length,
    }]);
    expect(redactProjection(doc.project()).plainText).toBe('e\u0301[REDACTED]');
  }
});

it.each([true, false])('converges around a promotion already shared=%s', shared => {
  const a = engine.create();
  a.replace(0, 0, '🚀Xč');
  if (shared) promote(a, 2, 'X');
  const base = a.version();
  const b = engine.create(a.exportSnapshot()), c = engine.create(a.exportSnapshot());
  if (!shared) promote(a, 2, 'X');
  b.replace(2, 2, '👨‍👩‍👧‍👦');
  c.replace(3, 3, '\u0301🚀');
  const peers = [a, b, c];
  const updates = peers.map(peer => peer.exportUpdate(base));
  for (const peer of peers) {
    for (const update of updates.reverse()) peer.applyUpdate(update);
    expect(peer.text).toBe('🚀👨‍👩‍👧‍👦X\u0301🚀č');
    expect(redactProjection(peer.project()).plainText).toBe('🚀👨‍👩‍👧‍👦[REDACTED]\u0301🚀č');
    expect(engine.create(peer.exportSnapshot()).project()).toEqual(a.project());
  }
});

it('does not shift a deleted span onto a neighbor and restores it on undo', () => {
  const doc = engine.create();
  doc.replace(0, 0, 'a🚀b');
  promote(doc, 1, '🚀');
  doc.replace(1, 3, '');
  expect(doc.project().spans).toEqual([]);
  expect(doc.undo()).toBe(true);
  expect(redactProjection(doc.project()).plainText).toBe('a[REDACTED]b');
});

it.each([1, 2, 3])('isolates undo and redo across %i peers', count => {
  const peers = Array.from({ length: count }, () => engine.create());
  expect(new Set(peers.map(p => p.peerId)).size).toBe(count);
  function sync(editor: TextStreamDocument, change: () => void) {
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

it('redacts overlapping ranges once and remaps public markers without leaking metadata', () => {
  const doc = engine.create();
  doc.replace(0, 0, '🚀abcdef');
  doc.promote({ spanId: 'b', startUtf16: 2, endUtf16: 5, label: '#secret' });
  doc.promote({ spanId: 'a', startUtf16: 2, endUtf16: 5, isSecret: true, label: 'abc' });
  doc.promote({ spanId: 'c', startUtf16: 4, endUtf16: 7, isSecret: true });
  promote(doc, 7, 'f', 'd', false);
  const projected = { ...doc.project(), snapshot: doc.exportSnapshot() };
  const restricted = redactProjection(projected);
  expect(restricted.plainText).toBe('🚀[REDACTED]f');
  expect(restricted.spans.map(s => s.spanId)).toEqual(['a', 'b', 'c', 'd']);
  expect(restricted.spans[3]).toMatchObject({ startUtf16: 12, startUnicode: 11, isSecret: false });
  expect(JSON.stringify(restricted)).not.toMatch(/abc|snapshot|cursor/);
});

const connectionString = process.env.STEP0_POSTGRES_URL;
it.skipIf(connectionString === undefined)('rebuilds ordered SQL markers and restricts secret reads after restart', async () => {
  const streamId = crypto.randomUUID();
  const doc = engine.create();
  doc.replace(0, 0, '🚀čprivateđ');
  promote(doc, 10, 'đ', 'z', false);
  doc.promote({ spanId: 'secret', label: '#secret', startUtf16: 3, endUtf16: 10 });
  promote(doc, 2, 'č', 'b', false);
  promote(doc, 2, 'č', 'a', false);
  const db = new Pool({ connectionString });
  let saved = false;
  try {
    await ensureStep0ProjectionSchema(db);
    await persistAcceptedState(db, engine, streamId, 1, doc);
    saved = true;
    const expected = { ...doc.project(), revision: 1 };
    const full = { authorizedForSecrets: true };
    expect(await readProjectedStream(db, streamId, full)).toEqual(expected);
    expect(expected.spans.map(s => s.spanId)).toEqual(['a', 'b', 'secret', 'z']);
    expect(expected.spans[2]).toMatchObject({ startUnicode: 2, endUnicode: 9, isSecret: true });
    await db.query('DELETE FROM step0_text_spans WHERE stream_id=$1', [streamId]);
    const client = await db.connect();
    try {
      await rebuildProjectionFromStoredSnapshot(client, engine, streamId);
    } finally { client.release(); }
    expect(await readProjectedStream(db, streamId, full)).toEqual(expected);
    const restricted = await readProjectedStream(db, streamId, { authorizedForSecrets: false });
    expect(restricted).toEqual({ ...redactProjection(expected), revision: 1 });
    expect(restricted?.plainText).toBe('🚀č[REDACTED]đ');
    expect(JSON.stringify(restricted)).not.toMatch(/private|snapshot|anchor|cursor/);
  } finally {
    try { if (saved) await db.query('DELETE FROM step0_text_streams WHERE stream_id=$1', [streamId]); }
    finally { await db.end(); }
  }
});

it('rejects conflicting peer promotions instead of exposing a secret under a reused ID', () => {
  const a = engine.create();
  a.replace(0, 0, 'Xy');
  const b = engine.create(a.exportSnapshot());
  promote(a, 0, 'X');
  promote(b, 1, 'y', 'x', false);
  expect(() => {
    a.applyUpdate(b.exportSnapshot());
    a.project();
  }).toThrow(/conflict/i);
});

it.each([1, 2])('deleting and undoing after a concurrent insertion at %i leaves neighbors alone', at => {
  for (let i = 0; i < 12; i++) {
    const a = engine.create();
    a.replace(0, 0, 'aXb');
    const b = engine.create(a.exportSnapshot());
    promote(a, 1, 'X');
    b.replace(at, at, '!');
    a.applyUpdate(b.exportSnapshot());
    const start = a.text.indexOf('X');
    a.replace(start, start + 1, '');
    expect(a.project().spans).toEqual([]);
    expect(a.undo()).toBe(true);
    const restored = engine.create(a.exportSnapshot());
    expect(redactProjection(restored.project()).plainText).toBe(a.text.replace('X', '[REDACTED]'));
    expect(a.redo()).toBe(true);
    expect(a.project().spans).toEqual([]);
  }
});

it.each(['🚀', 'č', '\u0301'])('keeps a sole %j at both document boundaries after restore and each incremental update', char => {
  const a = engine.create();
  a.replace(0, 0, char);
  promote(a, 0, char);
  const b = engine.create(a.exportSnapshot());
  const replay = engine.create(b.exportSnapshot());
  for (const [start, end, insert, expected] of [
    [0, 0, '🚀', '🚀[REDACTED]'],
    [2 + char.length, 2 + char.length, '\u0301', '🚀[REDACTED]\u0301'],
    [0, 2, '', '[REDACTED]\u0301'],
    [char.length, char.length + 1, '', '[REDACTED]'],
  ] as const) {
    const version = b.version();
    b.replace(start, end, insert);
    const update = b.exportUpdate(version);
    for (const doc of [a, replay]) {
      doc.applyUpdate(update);
      expect(redactProjection(doc.project()).plainText).toBe(expected);
      expect(doc.project()).toEqual(b.project());
    }
  }
});

it('does not group consecutive edits or undo a remote promotion', () => {
  const a = engine.create();
  a.replace(0, 0, 'A');
  a.replace(1, 1, 'B');
  const b = engine.create(a.exportSnapshot());
  promote(b, 0, 'A');
  a.applyUpdate(b.exportSnapshot());
  expect(a.undo()).toBe(true);
  expect(a.text).toBe('A');
  expect(redactProjection(a.project()).plainText).toBe('[REDACTED]');
  expect(a.redo()).toBe(true);
  expect(redactProjection(a.project()).plainText).toBe('[REDACTED]B');
});

it.each([
  ['aXb', 1, 2, ''],
  ['aXYZb', 1, 3, ''],
  ['aXYZb', 2, 4, ''],
  ['aXYZb', 2, 3, ''],
  ['a🚀b', 1, 3, 'ok'],
] as const)('redacts concurrent promotion in %s after undoing replacement [%i, %i)', (text, start, end, insert) => {
  const a = engine.create();
  a.replace(0, 0, text);
  const base = a.version();
  const b = engine.create(a.exportSnapshot());
  a.replace(start, end, insert);
  promote(b, 1, text.slice(1, -1));
  a.applyUpdate(b.exportUpdate(base));
  expect(a.undo()).toBe(true);
  b.applyUpdate(a.exportUpdate(base));
  for (const peer of [a, b, engine.create(a.exportSnapshot())]) {
    expect(peer.text).toBe(text);
    expect(redactProjection(peer.project()).plainText).toBe('a[REDACTED]b');
  }
  expect(a.redo()).toBe(true);
  expect(a.undo()).toBe(true);
  expect(redactProjection(a.project()).plainText).toBe('a[REDACTED]b');
});

it('clears labels on secret, nested, containing and partially overlapping spans only', () => {
  const doc = engine.create();
  doc.replace(0, 0, 'aprivateb');
  promote(doc, 1, 'private');
  for (const [spanId, startUtf16, endUtf16] of [
    ['nested', 2, 5], ['outer', 0, 9], ['left', 0, 2], ['right', 7, 9],
    ['before', 0, 1], ['after', 8, 9],
  ] as const) {
    doc.promote({ spanId, startUtf16, endUtf16, label: doc.text.slice(startUtf16, endUtf16) });
  }
  const restricted = redactProjection(doc.project());
  expect(restricted.plainText).toBe('a[REDACTED]b');
  expect(Object.fromEntries(restricted.spans.map(s => [s.spanId, s.label]))).toEqual({
    before: 'a', after: 'b', x: '', nested: '', outer: '', left: '', right: '',
  });
  doc.dispose();
});

it('keeps a concurrent secret covered across successive deletion undos', () => {
  const a = engine.create();
  a.replace(0, 0, 'aXYZb');
  const b = engine.create(a.exportSnapshot());
  a.replace(1, 2, '');
  a.replace(1, 3, '');
  promote(b, 1, 'XYZ');
  a.applyUpdate(b.exportSnapshot());
  for (const text of ['aYZb', 'aXYZb']) {
    expect(a.undo()).toBe(true);
    expect(a.text).toBe(text);
    expect(redactProjection(a.project()).plainText).toBe('a[REDACTED]b');
  }
});

it('keeps a later public neighbor public after repairing a concurrent secret', () => {
  const a = engine.create();
  a.replace(0, 0, 'aXb');
  const b = engine.create(a.exportSnapshot());
  a.replace(1, 2, '');
  promote(b, 1, 'X');
  a.applyUpdate(b.exportSnapshot());
  expect(a.undo()).toBe(true);
  a.replace(0, 1, '');
  expect(a.undo()).toBe(true);
  expect(redactProjection(a.project()).plainText).toBe('a[REDACTED]b');
});

it.each([1n, 18446744073709551614n])('detects offline deletion and undo across promotion snapshots, peer %s', peer => {
  const owner = engine.create();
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
  const informed = engine.create(owner.exportSnapshot());
  const version = informed.version();
  informed.replace(1, 2, '');
  expect(informed.changesFollow(version)).toBe(true);
  informed.dispose();
  const server = engine.create(owner.exportSnapshot());
  const promoted = server.version();
  server.applyUpdate(deletion);
  expect(server.changesFollow(promoted)).toBe(false);
  const restored = engine.create(server.exportSnapshot());
  restored.applyUpdate(restoration);
  expect(restored.changesFollow(promoted)).toBe(false);
  expect(restored.text).toBe('aΩb');
  for (const resource of [base, deleted, undo, text, offline]) resource.free();
  for (const doc of [owner, server, restored]) doc.dispose();
});
