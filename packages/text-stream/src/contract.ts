// All ranges are half-open. UTF-16 counts JS code units, Unicode counts
// scalar values (including combining marks and ZWJ), UTF-8 counts bytes.
export type OffsetUnit = 'utf16' | 'unicode' | 'utf8';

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
  isSecret?: boolean;
  label?: string;
}

export interface ProjectedSpan extends Required<SpanPromotionInput> {
  labelRedacted?: boolean;
  startUnicode: number;
  endUnicode: number;
}

export interface TextStreamProjection {
  plainText: string;
  spans: ProjectedSpan[];
}

export interface RedactedTextStreamProjection extends TextStreamProjection {
  redacted: true;
}

export interface TextStreamEngine {
  readonly name: string;
  create(snapshot?: Uint8Array): TextStreamDocument;
}

// Sequential UTF-16 operations, including retained runs for unchanged text.
export type TextDelta = { retain: number } | { insert: string } | { delete: number };

export interface TextStreamDocument {
  readonly peerId: string;
  readonly text: string;
  replace(startUtf16: number, endUtf16: number, text: string): void;
  // Group synchronous edits into one local undo step.
  transact?(edit: () => void): void;
  promote(input: SpanPromotionInput): void;
  undo(): boolean;
  redo(): boolean;
  version(): Uint8Array;
  // Every operation added since this version must causally include it.
  changesFollow(version: Uint8Array): boolean;
  exportUpdate(from: Uint8Array): Uint8Array;
  exportSnapshot(): Uint8Array;
  applyUpdate(update: Uint8Array, onTextChange?: (delta: TextDelta[]) => void): void;
  project(): TextStreamProjection;
  // Private persistence metadata, deliberately separate from the read model.
  anchor(spanId: string): unknown;
  dispose(): void;
}

export function compareSpans(a: ProjectedSpan, b: ProjectedSpan) {
  return a.startUtf16 - b.startUtf16 || a.endUtf16 - b.endUtf16 ||
    (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0);
}

export function redactProjection(source: TextStreamProjection): RedactedTextStreamProjection {
  const spans = [...source.spans].sort(compareSpans);
  const ranges: { start: number; end: number }[] = [];
  for (const span of spans) {
    if (!span.isSecret && span.label !== '#secret') continue;
    const { startUtf16: start, endUtf16: end } = span;
    if (!sliceByUtf16(source.plainText, start, end)) throw new RangeError('Empty secret');
    const previous = ranges.at(-1);
    if (previous && start < previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  const marker = '[REDACTED]';
  let plainText = '', cursor = 0;
  for (const { start, end } of ranges) {
    plainText += source.plainText.slice(cursor, start) + marker;
    cursor = end;
  }
  plainText += source.plainText.slice(cursor);

  // Map even partially overlapping public markers into the filtered text.
  function remap(offset: number, right: boolean) {
    let shift = 0;
    for (const { start, end } of ranges) {
      if (offset <= start) break;
      if (offset < end) return start + shift + (right ? marker.length : 0);
      shift += marker.length - (end - start);
    }
    return offset + shift;
  }
  return {
    plainText, redacted: true,
    spans: spans.map(span => {
      const startUtf16 = remap(span.startUtf16, false);
      const endUtf16 = remap(span.endUtf16, true);
      const isSecret = span.isSecret || span.label === '#secret';
      const overlapsSecret = ranges.some(({ start, end }) => span.startUtf16 < end && span.endUtf16 > start);
      return {
        spanId: span.spanId, isSecret, label: isSecret || overlapsSecret || span.labelRedacted ? '' : span.label,
        startUtf16, endUtf16,
        startUnicode: utf16ToUnicodeOffset(plainText, startUtf16),
        endUnicode: utf16ToUnicodeOffset(plainText, endUtf16),
      };
    }),
  };
}
