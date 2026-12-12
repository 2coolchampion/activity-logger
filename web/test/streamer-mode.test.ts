import { expect, test } from 'vitest';
import { filterText, visibleRecords, selectionPreview } from '@activity-logger/core/secret-redaction';

test('Streamer Mode filters containers and traits before previews and selections', () => {
  const records = [
    { is_secret: true, data: 'hidden' },
    { is_secret: false, data: 'visible' },
  ];
  expect(visibleRecords(records, true)).toEqual([records[1]]);
  expect(visibleRecords(records, true, true)).toEqual([]);
  const span = (start_utf16: number, end_utf16: number, is_secret = true) => ({
    span_id: String(start_utf16),
    start_utf16,
    end_utf16,
    start_unicode: start_utf16 - 1,
    end_unicode: end_utf16 - 1,
    is_secret,
    label: 'hidden',
  });
  const source = { plain_text: '🚀abc!', spans: [span(3, 5), span(2, 4), span(4, 6, false)] };
  const safe = filterText(source, true);
  expect(safe.plain_text).toBe('🚀[REDACTED]!');
  expect(safe.spans.map((s) => s.span_id)).toEqual(['4']);
  expect(safe.spans.every((s) => s.label === '')).toBe(true);
  expect(safe.spans[0]).toMatchObject({ start_utf16: 2, end_utf16: 13, start_unicode: 1, end_unicode: 12 });
  expect(selectionPreview(source, 3, 4, true)).toBe('[REDACTED]');
  expect(selectionPreview(source, 3, 4, false)).toBe('b');
});

test('past overlap protects a label after the secret character disappears', () => {
  const source = {
    plain_text: 'ab',
    spans: [
      {
        span_id: 'public',
        start_utf16: 0,
        end_utf16: 2,
        start_unicode: 0,
        end_unicode: 2,
        is_secret: false,
        label: 'Ω',
        label_redacted: true,
      },
    ],
  };
  expect(filterText(source, true).spans[0].label).toBe('');
  expect(filterText(source, false).spans[0].label).toBe('Ω');
});
