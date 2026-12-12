import { describe, expect, it } from 'vitest';
import { loroEngine } from '@activity-logger/text-stream';
import { fromText, mapSelection, pmPosToUtf16, textDiff, toText, utf16ToPmPos } from '../src/prosemirror-text-stream';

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
