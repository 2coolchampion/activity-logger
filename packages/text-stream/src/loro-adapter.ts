import { Cursor, LoroDoc, UndoManager, VersionVector } from 'loro-crdt';
import {
  compareSpans, sliceByUtf16, utf16ToUnicodeOffset,
  type ProjectedSpan, type SpanPromotionInput, type TextDelta, type TextStreamDocument, type TextStreamEngine,
} from './contract.ts';

export const loroEngine: TextStreamEngine = {
  name: 'loro',
  create: snapshot => new LoroStream(snapshot),
};

type Anchor = { key: string; first: number[]; last: number[]; isSecret: boolean; label: string };

class LoroStream implements TextStreamDocument {
  private readonly doc = new LoroDoc();
  private readonly content = this.doc.getText('content');
  private readonly spans = this.doc.getMap('spans');
  private readonly history: UndoManager;
  // Earlier local history may still contain pieces of a repaired secret.
  private readonly repairedAt = new Map<string, number>();
  private historyCounter = 0;

  constructor(snapshot?: Uint8Array) {
    // Dynamic style keys allow overlapping spans to coexist after import.
    this.doc.configDefaultTextStyle({ expand: 'none' });
    if (snapshot) this.applyUpdate(snapshot);
    // Each new LoroDoc allocates its own random peer, including on restore.
    this.history = new UndoManager(this.doc, {
      mergeInterval: 0, excludeOriginPrefixes: ['trim-boundary', 'restore-secret'],
      onPop: (_, __, range) => { this.historyCounter = range.start; },
    });
  }

  get peerId() { return this.doc.peerIdStr; }
  get text() { return this.content.toString(); }

  transact(edit: () => void) {
    this.history.groupStart();
    try { edit(); } finally { this.history.groupEnd(); }
  }

  replace(start: number, end: number, text: string) {
    sliceByUtf16(this.text, start, end);
    if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) throw new RangeError('Invalid text');
    if (start !== end) this.trimBeforeDelete(start, end);
    this.content.splice(start, end - start, text);
    this.doc.commit();
  }

  promote({ spanId, startUtf16: start, endUtf16: end, label = '', isSecret = false }: SpanPromotionInput) {
    if (typeof spanId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(spanId) ||
        typeof label !== 'string' || label.includes('\0') || typeof isSecret !== 'boolean' || this.spans.get(spanId) != null ||
        !sliceByUtf16(this.text, start, end)) throw new RangeError('Invalid promotion');
    // Both APIs use UTF-16. Bind side 0 to the first character itself.
    // An exclusive-end cursor would follow the next character on insertion.
    const first = this.capture(start);
    const lastStart = end - [...this.text.slice(start, end)].at(-1)!.length;
    const last = lastStart === start ? first : this.capture(lastStart);
    const key = 'span_' + this.peerId + '_' + spanId;
    this.doc.configTextStyle({ [key]: { expand: 'none' } });
    this.content.mark({ start, end }, key, true);
    this.spans.set(spanId, {
      key, first, last, isSecret: isSecret || label === '#secret',
      label: label || (isSecret ? '#secret' : ''),
    });
    this.doc.commit();
  }

  private capture(offset: number) {
    const cursor = this.content.getCursor(offset, 0);
    if (!cursor?.pos()) throw new RangeError('Missing character');
    try { return Array.from(cursor.encode()); } finally { cursor.free(); }
  }

  private resolve(encoded: number[], deleted = false) {
    const cursor = Cursor.decode(Uint8Array.from(encoded));
    const position = this.doc.getCursorPos(cursor);
    cursor.free();
    const tombstoned = !!position?.update;
    position?.update?.free();
    return tombstoned === deleted ? position?.offset : undefined;
  }

  anchor(spanId: string) {
    const anchor = this.spans.get(spanId) as Anchor | undefined;
    if (!anchor || typeof anchor.label !== 'string' || typeof anchor.isSecret !== 'boolean' ||
        !Array.isArray(anchor.first) || !Array.isArray(anchor.last)) throw new Error('Invalid span metadata');
    return anchor;
  }

  private markedRanges() {
    const plainText = this.text;
    const ranges = new Map<string, { start: number; end: number }>();
    let offset = 0;
    for (const delta of this.content.toDelta()) {
      const end = offset + (delta.insert?.length ?? 0);
      for (const key of Object.keys(delta.attributes ?? {})) {
        if (!key.startsWith('span_')) continue;
        const id = key.slice(key.indexOf('_', 5) + 1);
        if (this.anchor(id).key !== key) throw new Error('Conflicting span ID');
        ranges.set(id, { start: ranges.get(id)?.start ?? offset, end });
      }
      offset = end;
    }
    const result = [];
    // A deleted character loses its mark. Never promote its surviving
    // neighbor just because Loro can still resolve the tombstoned cursor.
    for (const [spanId, range] of ranges) {
      // A concurrent insert from a peer that has not seen the mark can be
      // included despite expand:none. Clamp to both live character IDs.
      // A deleted endpoint (including an undo reinsert) falls back to the mark.
      const { first, last, isSecret, label } = this.anchor(spanId);
      const startUtf16 = this.resolve(first) ?? range.start;
      const lastStart = this.resolve(last);
      const endUtf16 = lastStart === undefined ? range.end :
        lastStart + (plainText.codePointAt(lastStart)! > 0xffff ? 2 : 1);
      result.push({ spanId, range, isSecret, label, startUtf16, endUtf16 });
    }
    return result;
  }

  // Undo reinserts deleted text with fresh character IDs. Before losing the
  // original IDs, trim any concurrent overhang so undo inherits exact marks.
  private trimBeforeDelete(start: number, end: number) {
    let changed = false;
    for (const { spanId, range, startUtf16, endUtf16 } of this.markedRanges()) {
      if (end <= startUtf16 || start >= endUtf16) continue;
      const { key } = this.anchor(spanId);
      if (range.start < startUtf16) {
        this.content.unmark({ start: range.start, end: startUtf16 }, key);
        changed = true;
      }
      if (endUtf16 < range.end) {
        this.content.unmark({ start: endUtf16, end: range.end }, key);
        changed = true;
      }
    }
    if (changed) this.doc.commit({ origin: 'trim-boundary' });
  }

  project() {
    const plainText = this.text;
    const spans: ProjectedSpan[] = this.markedRanges().map(({ spanId, isSecret, label, startUtf16, endUtf16 }) => ({
      spanId, isSecret, label, startUtf16, endUtf16,
      startUnicode: utf16ToUnicodeOffset(plainText, startUtf16),
      endUnicode: utf16ToUnicodeOffset(plainText, endUtf16),
    }));
    return { plainText, spans: spans.sort(compareSpans) };
  }

  undo() { return this.restore(() => this.history.undo()); }
  redo() { return this.restore(() => this.history.redo()); }

  private restore(action: () => boolean) {
    // Resolve deleted endpoints before undo moves their insertion points.
    // A partially deleted secret can still have a live mark at the other end.
    const pending = new Map<string, number[]>();
    for (const id of this.spans.keys()) {
      const { first, last, isSecret } = this.anchor(id);
      if (!isSecret) continue;
      const offsets = [first, last].map(c => this.resolve(c, true)).filter(n => n !== undefined);
      if (offsets.length) pending.set(id, offsets);
    }
    // Successive deletions can collapse both endpoints to one position.
    // Once rebound, either edge may receive the rest on a later undo.
    const boundaries = this.repairedAt.size ? this.markedRanges() : [];
    if (!pending.size && !boundaries.length) return action();

    const delta: TextDelta[] = [];
    const unsubscribe = this.content.subscribe(batch => {
      for (const { diff } of batch.events) if (diff.type === 'text') delta.push(...diff.diff);
    });
    try {
      if (!action()) return false;
    } finally { unsubscribe(); }

    const edits = restoredSlices(delta);
    if (!edits.length) return true;
    for (const span of boundaries) {
      const repairedAt = this.repairedAt.get(span.spanId);
      // Newer edits already saw the repaired mark, including public neighbors.
      if (!span.isSecret || repairedAt === undefined || this.historyCounter >= repairedAt) continue;
      const offsets = pending.get(span.spanId) ?? [];
      pending.set(span.spanId, [...offsets, span.startUtf16, span.endUtf16]);
    }
    const live = new Map(this.markedRanges().map(s => [s.spanId, s]));
    for (const [id, offsets] of pending) {
      const restored = edits.filter(edit => offsets.some(n => edit.from <= n && n <= edit.to));
      if (!restored.length) continue;
      // When a replacement also deleted neighbors we cannot distinguish
      // them from secret characters. Protect the entire restored run.
      const span = live.get(id);
      const start = Math.min(span?.startUtf16 ?? Infinity, restored[0]!.start);
      const end = Math.max(span?.endUtf16 ?? 0, restored.at(-1)!.end);
      if (span && span.startUtf16 === start && span.endUtf16 === end) continue;
      this.repairedAt.set(id, this.historyCounter);
      const anchor = this.anchor(id);
      const last = end - [...this.text.slice(start, end)].at(-1)!.length;
      this.content.mark({ start, end }, anchor.key, true);
      this.spans.set(id, { ...anchor, first: this.capture(start), last: this.capture(last) });
    }
    this.doc.commit({ origin: 'restore-secret' });
    return true;
  }
  version() {
    const version = this.doc.oplogVersion();
    try { return version.encode(); } finally { version.free(); }
  }
  changesFollow(version: Uint8Array) {
    const base = VersionVector.decode(version);
    const current = this.doc.oplogVersion();
    try {
      // Per-peer counters form a causal chain. Check the first new op,
      // even if the update also contains a later merge of both branches.
      for (const [peer, end] of current.toJSON()) {
        const counter = base.get(peer) ?? 0;
        if (end <= counter) continue;
        const seen = this.doc.frontiersToVV([{ peer, counter }]);
        try {
          if (seen.compare(base) !== 1) return false;
        } finally { seen.free(); }
      }
      return true;
    } finally {
      base.free();
      current.free();
    }
  }
  exportUpdate(version: Uint8Array) {
    const from = VersionVector.decode(version);
    try { return this.doc.export({ mode: 'update', from }); } finally { from.free(); }
  }
  exportSnapshot() { return this.doc.export({ mode: 'snapshot' }); }
  applyUpdate(bytes: Uint8Array, onTextChange?: (delta: TextDelta[]) => void) {
    // Character identity disambiguates edits in repeated text for editor selections.
    const unsubscribe = onTextChange && this.content.subscribe(batch => {
      for (const { diff } of batch.events) if (diff.type === 'text') onTextChange(diff.diff);
    });
    try {
      if (this.doc.import(bytes).pending?.size) throw new Error('Missing update dependencies');
    } finally { unsubscribe?.(); }
  }
  dispose() {
    this.history.free();
    this.content.free();
    this.spans.free();
    this.doc.free();
  }
}

// Adjacent inserts and deletes form one replacement, in either order.
// Track both coordinate spaces even when a grouped undo has zero net growth.
function restoredSlices(delta: TextDelta[]) {
  const slices = [];
  let from = 0, start = 0, to = 0, end = 0;
  for (const op of delta) {
    if ('insert' in op) end += op.insert.length;
    else if ('delete' in op) to += op.delete;
    else {
      if (end > start) slices.push({ from, to, start, end });
      from = to += op.retain;
      start = end += op.retain;
    }
  }
  if (end > start) slices.push({ from, to, start, end });
  return slices;
}
