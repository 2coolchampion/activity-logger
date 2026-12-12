import { redactProjection } from '@activity-logger/text-stream/contract';

export interface TextSpan {
  span_id: string;
  start_utf16: number;
  end_utf16: number;
  start_unicode: number;
  end_unicode: number;
  label: string;
  is_secret: boolean;
  label_redacted?: boolean;
}
interface Projection {
  plain_text: string;
  spans: TextSpan[];
}
export function visibleRecords<T extends { is_secret?: boolean }>(
  rows: T[],
  mask: boolean,
  protectedParent = false,
) {
  return mask ? rows.filter((row) => !protectedParent && !row.is_secret) : rows;
}

// Use the same half-open range mapping as the engine contract. Only the
// public projection fields cross this boundary, never anchors or snapshots.
export function filterText(source: Projection, mask: boolean) {
  const input = {
    plainText: source.plain_text,
    spans: source.spans.map((s) => ({
      spanId: s.span_id,
      startUtf16: s.start_utf16,
      endUtf16: s.end_utf16,
      startUnicode: s.start_unicode,
      endUnicode: s.end_unicode,
      label: s.label,
      isSecret: s.is_secret,
      labelRedacted: s.label_redacted,
    })),
  };
  const { plainText, spans } = mask ? redactProjection(input) : input;
  return {
    plain_text: plainText,
    redacted: mask,
    spans: spans
      .filter((s) => !mask || !s.isSecret)
      .map((s) => ({
        span_id: s.spanId,
        start_utf16: s.startUtf16,
        end_utf16: s.endUtf16,
        start_unicode: s.startUnicode,
        end_unicode: s.endUnicode,
        label: s.label,
        is_secret: s.isSecret,
      })),
  };
}

export function selectionPreview(source: Projection, start: number, end: number, mask: boolean) {
  if (start === end) return '';
  const selection = {
    span_id: '',
    start_utf16: start,
    end_utf16: end,
    start_unicode: 0,
    end_unicode: 0,
    label: '',
    is_secret: false,
  };
  const safe = filterText({ ...source, spans: [...source.spans, selection] }, mask);
  const range = safe.spans.find((s) => s.span_id === '')!;
  return safe.plain_text.slice(range.start_utf16, range.end_utf16);
}
