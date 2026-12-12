import { filterText, type TextSpan } from './secret-redaction.ts';

export const events = [
  'edit',
  'promote',
  'overlap',
  'crashBeforeCommit',
  'crashAfterDO',
  'lostAck',
  'alarm',
  'downgrade',
  'read',
] as const;
export type StreamEvent = (typeof events)[number];
interface Image {
  revision: number;
  plain_text: string;
  spans: TextSpan[];
}
export interface StreamState {
  accepted: Image;
  projected: Image;
  outbox: number | null;
  // An intent without a SQL reservation must be discarded after restart.
  rolledBack: boolean;
  resident: boolean;
  receipts: number[];
  entities: string[];
  privileged: boolean;
  cache: string | null;
}
export function initialStream(): StreamState {
  const empty = { revision: 0, plain_text: 'XΩ', spans: [] };
  return {
    accepted: empty,
    projected: empty,
    outbox: null,
    rolledBack: false,
    resident: true,
    receipts: [],
    entities: [],
    privileged: true,
    cache: null,
  };
}

export function restrictedRead(s: StreamState) {
  if (s.projected.revision !== s.accepted.revision) return null;
  return filterText(s.projected, true).plain_text;
}

// Abstract Loro peers by character identity. An adjacent insertion moves
// the offsets, while a promotion creates an anchor only on first use.
export function transition(s: StreamState, event: StreamEvent): StreamState {
  if (event === 'downgrade') return { ...s, privileged: false, cache: null };
  if (event === 'read')
    return {
      ...s,
      cache: restrictedRead(s) === null ? null : s.privileged ? s.projected.plain_text : restrictedRead(s),
    };
  if (event === 'crashBeforeCommit' && !s.outbox) {
    return { ...s, resident: false, cache: null, rolledBack: true, outbox: s.accepted.revision + 1 };
  }
  if (event === 'crashAfterDO' && s.outbox) return { ...s, resident: false, cache: null };
  if (event === 'alarm' || event === 'lostAck') {
    if (s.rolledBack) return { ...s, rolledBack: false, outbox: null, resident: true };
    if (!s.outbox) return s;
    const replay = s.receipts.includes(s.outbox);
    const promoted = s.accepted.spans.filter((span) => span.span_id === String(s.outbox));
    return {
      ...s,
      projected: s.accepted,
      resident: event !== 'lostAck',
      outbox: event === 'alarm' ? null : s.outbox,
      receipts: replay ? s.receipts : [...s.receipts, s.outbox],
      entities: replay ? s.entities : [...s.entities, ...promoted.map((span) => span.span_id)],
    };
  }
  if (s.outbox || event === 'crashBeforeCommit' || event === 'crashAfterDO') return s;
  const revision = s.accepted.revision + 1;
  let { plain_text, spans } = s.accepted;
  if (event === 'edit') {
    plain_text = 'č' + plain_text;
    spans = spans.map((m) => ({
      ...m,
      start_utf16: m.start_utf16 + 1,
      end_utf16: m.end_utf16 + 1,
      start_unicode: m.start_unicode + 1,
      end_unicode: m.end_unicode + 1,
    }));
  } else {
    if (!s.privileged) return s;
    const start = plain_text.indexOf('X'),
      end = start + (event === 'promote' ? 1 : 2);
    spans = [
      ...spans,
      {
        span_id: String(revision),
        start_utf16: start,
        end_utf16: end,
        start_unicode: start,
        end_unicode: end,
        is_secret: true,
        label: 'X',
      },
    ];
  }
  return { ...s, accepted: { revision, plain_text, spans }, outbox: revision, cache: null };
}
