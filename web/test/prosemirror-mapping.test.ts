import { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { loroEngine, redactProjection } from '@activity-logger/text-stream';
import { applyStreamTransactions, fromText, mapSelection, pmPosToUtf16, textDiff, toText, utf16ToPmPos } from '../src/prosemirror-text-stream';

describe('paragraph positions', () => {
  it.each(['', '\n', '\na\n\nb\n', 'čćžšđ\nČĆŽŠĐ', 'e\u0301🚀\n🚀'])('round trips %j', text => {
    const doc = fromText(text);
    expect(toText(doc)).toBe(text);
    for (let i = 0; i <= text.length; i++) {
      const pos = utf16ToPmPos(doc, i);
      expect(doc.resolve(pos).depth).toBe(1);
      expect(pmPosToUtf16(doc, pos)).toBe(i);
    }
  });
  it('skips both structural tokens between paragraphs', () => {
    const doc = fromText('a\n\nb');
    expect([0, 1, 2, 3, 4].map(i => utf16ToPmPos(doc, i))).toEqual([1, 2, 4, 6, 7]);
    expect(() => utf16ToPmPos(doc, 5)).toThrow();
  });
});

it('keeps replacements on scalar boundaries', () => {
  expect(textDiff('č🚀x', 'č🚁x')).toEqual({ start: 1, end: 3, insert: '🚁' });
  expect(textDiff('aaa', 'aaaa', 1)).toEqual({ start: 1, end: 1, insert: 'a' });
  expect(textDiff('a\nb', 'ab')).toEqual({ start: 1, end: 2, insert: '' });
});

it('keeps a backwards selection inside boundary insertions', () => {
  expect(mapSelection({ anchor: 4, head: 1 }, [
    { retain: 1 }, { insert: '🚀' }, { retain: 3 }, { insert: 'č' },
  ])).toEqual({ anchor: 6, head: 3 });
  expect(mapSelection({ anchor: 2, head: 2 }, [{ retain: 1 }, { delete: 3 }]))
    .toEqual({ anchor: 1, head: 1 });
});

it('maps repeated text and disjoint remote edits by actual CRDT position', () => {
  const a = loroEngine.create();
  a.replace(0, 0, '🚀aaaa');
  const b = loroEngine.create(a.exportSnapshot());
  try {
    const version = a.version();
    a.replace(2, 2, 'a');
    a.replace(7, 7, 'a');
    let selection = { anchor: 3, head: 5 };
    b.applyUpdate(a.exportUpdate(version), delta => { selection = mapSelection(selection, delta); });
    expect(selection).toEqual({ anchor: 4, head: 6 });
    expect(b.text).toBe('🚀aaaaaa');
  } finally { a.dispose(); b.dispose(); }
});

it('moves a across a secret in one undo step without replacing X', () => {
  const stream = loroEngine.create();
  stream.replace(0, 0, 'aXb');
  stream.promote({ spanId: 'x', startUtf16: 1, endUtf16: 2, isSecret: true });
  const anchor = stream.anchor('x');
  const state = EditorState.create({ doc: fromText(stream.text) });
  const tr = state.tr.delete(1, 2).insertText('a', 3);
  applyStreamTransactions(stream, [tr]);
  expect(stream.text).toBe('Xba');
  expect(stream.anchor('x')).toEqual(anchor);
  expect(redactProjection(stream.project()).plainText).toBe('[REDACTED]ba');
  expect(stream.undo()).toBe(true);
  expect(stream.text).toBe('aXb');
  expect(redactProjection(stream.project()).plainText).toBe('a[REDACTED]b');
  expect(stream.redo()).toBe(true);
  expect(redactProjection(stream.project()).plainText).toBe('[REDACTED]ba');
  stream.dispose();
});

it('maps each step against its own paragraph boundaries in a buffered edit', () => {
  const stream = loroEngine.create();
  stream.replace(0, 0, '🚀Xb');
  stream.promote({ spanId: 'x', startUtf16: 2, endUtf16: 3, isSecret: true });
  const state = EditorState.create({ doc: fromText(stream.text) });
  const split = state.tr.split(3).insertText('!', 6);
  const next = state.apply(split).tr.insertText('č', 1);
  applyStreamTransactions(stream, [split, next]);
  expect(stream.text).toBe('č🚀\nX!b');
  expect(redactProjection(stream.project()).plainText).toBe('č🚀\n[REDACTED]!b');
  expect(stream.undo()).toBe(true);
  expect(redactProjection(stream.project()).plainText).toBe('🚀[REDACTED]b');
  stream.dispose();
});
