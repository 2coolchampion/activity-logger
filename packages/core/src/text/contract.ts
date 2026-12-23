// All ranges are half-open. UTF-16 counts JS code units, Unicode counts
// scalar values (including combining marks and ZWJ), UTF-8 counts bytes.
type OffsetUnit = 'utf16' | 'unicode' | 'utf8';

function convert(text: string, offset: number, from: OffsetUnit, to: OffsetUnit): number {
  const position = { utf16: 0, unicode: 0, utf8: 0 };
  for (const char of text) {
    if (position[from] >= offset) break;
    const cp = char.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) throw new RangeError('Unpaired surrogate');
    position.utf16 += char.length;
    position.unicode++;
    position.utf8 += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  if (position[from] !== offset) throw new RangeError('Expected a scalar boundary');
  return position[to];
}

export const utf16ToUnicodeOffset = (s: string, n: number) => convert(s, n, 'utf16', 'unicode');
export const unicodeToUtf16Offset = (s: string, n: number) => convert(s, n, 'unicode', 'utf16');
export const utf16ToUtf8Offset = (s: string, n: number) => convert(s, n, 'utf16', 'utf8');
export const utf8ToUtf16Offset = (s: string, n: number) => convert(s, n, 'utf8', 'utf16');

export function sliceByUtf16(text: string, start: number, end: number) {
  if (end < start) throw new RangeError('Reversed range');
  utf16ToUnicodeOffset(text, start);
  utf16ToUnicodeOffset(text, end);
  return text.slice(start, end);
}

export function sliceByUnicode(text: string, start: number, end: number) {
  if (end < start) throw new RangeError('Reversed range');
  return text.slice(unicodeToUtf16Offset(text, start), unicodeToUtf16Offset(text, end));
}

export interface SpanPromotionInput {
  spanId: string;
  startUtf16: number;
  endUtf16: number;
}

export interface ProjectedSpan extends SpanPromotionInput {
  startUnicode: number;
  endUnicode: number;
}

export function compareSpans(a: ProjectedSpan, b: ProjectedSpan) {
  return a.startUtf16 - b.startUtf16 || a.endUtf16 - b.endUtf16 ||
    (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0);
}
