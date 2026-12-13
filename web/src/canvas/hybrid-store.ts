import {
  deletionStep, inspectDeletion, resolveCanonical, resolveContainerPath,
  type DeletionDecision, type DeletionState,
} from '@activity-logger/core/containers';
import { prepareAuthorizedCanvasItems, type CanvasItem } from '@activity-logger/core/layout';
import { filterText } from '@activity-logger/core/secret-redaction';
import { utf16ToUnicodeOffset, type ProjectedSpan } from '@activity-logger/text-stream';
import { textDiff } from '../prosemirror-text-stream';
import { encodeClipboard, type CanvasPastePayload, type CanvasPasteTarget, type PlainCopy } from './clipboard';
import { Draft, type Range, type TextEdit } from './draft';
import { narrowExclusions } from './journal';
import type { CanvasPrivacy } from './privacy';

type Anchor = Range & { owner: string; extended?: boolean };
type Link = { id: string; consumer: string; target: string; input?: string; local?: boolean; offset?: number; via?: string[] };
export interface HybridSnapshot {
  drafts: ReturnType<Draft['save']>[];
  anchors: [string, Anchor][];
  excluded: string[];
  tombstones: string[];
  links: Link[];
  invalidations: Link[];
  version: number;
  snapshotId: string;
}
type Result = { ok: true; entityId: string } | { ok: false; code: 'recursive_container_cycle' | 'unavailable' };
const unavailable = { ok: false, code: 'unavailable' } as const;
const cycle = { ok: false, code: 'recursive_container_cycle' } as const;
const secret = (span: ProjectedSpan) => span.isSecret || span.label === '#secret';
const overlaps = (a: Range, b: Range) => a.startUtf16 < b.endUtf16 && a.endUtf16 > b.startUtf16;

function marker(text: string, range: Range): ProjectedSpan {
  const { startUtf16, endUtf16 } = range;
  return { spanId: crypto.randomUUID(), startUtf16, endUtf16, label: '#secret', isSecret: true,
    startUnicode: utf16ToUnicodeOffset(text, startUtf16), endUnicode: utf16ToUnicodeOffset(text, endUtf16) };
}

function sliceMarkers(body: string, range: Range, spans: readonly ProjectedSpan[]) {
  return spans.filter(s => secret(s) && overlaps(s, range)).map(s => marker(body, {
    startUtf16: Math.max(0, s.startUtf16 - range.startUtf16),
    endUtf16: Math.min(body.length, s.endUtf16 - range.startUtf16),
  }));
}

// Keep identity across replacement of both endpoints, when the original
// character anchors no longer exist. Adjacent prose stays outside the range.
function remap(range: Range, { start, end, insert }: ReturnType<typeof textDiff>): Range {
  const delta = insert.length - (end - start);
  if (end <= range.startUtf16)
    return { startUtf16: range.startUtf16 + delta, endUtf16: range.endUtf16 + delta };
  if (start >= range.endUtf16) return range;
  return { startUtf16: Math.min(start, range.startUtf16), endUtf16: Math.max(end, range.endUtf16) + delta };
}

export class HybridStore {
  readonly drafts = new Map<string, Draft>();
  readonly anchors = new Map<string, Anchor>();
  readonly tombstones = new Set<string>();
  private links: Link[] = [];
  private invalidations: Link[] = [];
  private excluded = new Set(narrowExclusions);
  private version = 0;
  private snapshotId = 'initial';
  private syncing = false;
  private privacy: CanvasPrivacy;

  constructor(items: CanvasItem[], privacy: CanvasPrivacy, private notify = () => {}) {
    this.privacy = privacy;
    for (const item of items) this.add(item);
  }

  snapshot(): HybridSnapshot {
    return structuredClone({
      drafts: [...this.drafts.values()].map(d => d.save()), anchors: [...this.anchors],
      excluded: [...this.excluded], tombstones: [...this.tombstones], links: this.links,
      invalidations: this.invalidations, version: this.version, snapshotId: this.snapshotId,
    });
  }

  restore(state: HybridSnapshot) {
    this.drafts.clear();
    this.anchors.clear();
    this.tombstones.clear();
    for (const draft of state.drafts) this.add(draft.source, draft.revision, draft.snapshot);
    for (const [id, anchor] of state.anchors) this.anchors.set(id, anchor);
    for (const id of state.tombstones) this.tombstones.add(id);
    this.excluded = new Set(state.excluded);
    this.links = state.links;
    this.invalidations = state.invalidations;
    this.version = state.version;
    this.snapshotId = state.snapshotId;
  }

  get masked() { return this.privacy.streamer || this.privacy.narrow; }
  restrict(privacy: CanvasPrivacy) { this.privacy = privacy; }

  private publish() {
    this.version++;
    this.snapshotId = crypto.randomUUID();
    this.notify();
  }

  private add(item: CanvasItem, revision = 0, snapshot?: Uint8Array) {
    const { entityId } = item;
    const isSecret = !!item.isSecret || item.traits.some(t =>
      (typeof t === 'string' ? t : t.name).replace(/^#/, '').toLowerCase() === 'secret');
    const draft = new Draft({ ...item, isSecret }, (before, edits) => {
      if (this.drafts.get(entityId) === draft) this.changed(entityId, before, edits);
    }, revision, snapshot);
    this.drafts.set(entityId, draft);
  }

  private moveAttachments(id: string, edits: TextEdit[]) {
    for (const link of this.links) {
      if (link.consumer !== id || link.offset === undefined) continue;
      for (const { start, end, insert } of edits) {
        if (link.offset <= start) continue;
        link.offset = Math.max(start, link.offset - (end - start)) + insert.length;
      }
    }
  }

  private changed(id: string, before: CanvasItem, edits?: TextEdit[]) {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const draft = this.drafts.get(id)!;
      const anchor = this.anchors.get(id);
      const owner = anchor?.owner ?? id;
      const parent = this.drafts.get(owner)!;
      const old = anchor ? parent.source : before;
      if (anchor) {
        const { startUtf16 } = anchor;
        const edit = textDiff(before.body, draft.source.body);
        parent.edit(stream => stream.replace(startUtf16 + edit.start, startUtf16 + edit.end, edit.insert));
        // A span editor owns its boundary insertions. Loro's non-expanding
        // character marks still delimit ordinary edits made in the parent.
        anchor.extended = true;
        anchor.endUtf16 = startUtf16 + draft.source.body.length;
      }
      const body = parent.source.body;
      const diff = textDiff(old.body, body);
      this.moveAttachments(owner, !anchor && edits ? edits : [diff]);
      if (anchor) this.moveAttachments(id, edits ?? [textDiff(before.body, draft.source.body)]);
      const spans = [...parent.source.spans ?? []];
      // Replacing a marked run can erase its Loro marks. Protect the
      // replacement even when the operation removed the last marked glyph.
      for (const previous of old.spans?.filter(secret) ?? []) {
        const next = remap(previous, diff);
        if (next.endUtf16 > next.startUtf16 && !spans.some(s => secret(s) &&
          s.startUtf16 <= next.startUtf16 && s.endUtf16 >= next.endUtf16))
          spans.push(marker(body, next));
      }
      for (const [childId, range] of this.anchors) {
        if (range.owner !== owner) continue;
        const child = this.drafts.get(childId)!;
        if (childId !== id) {
          const live = !range.extended && spans.find(s => s.spanId === childId);
          const next = live || remap(range, diff);
          if (!live) range.extended = true;
          range.startUtf16 = next.startUtf16;
          range.endUtf16 = next.endUtf16;
          const slice = body.slice(range.startUtf16, range.endUtf16);
          this.moveAttachments(childId, [textDiff(child.source.body, slice)]);
          child.setText(slice);
        }
        if (child.source.isSecret && range.endUtf16 > range.startUtf16 &&
            !spans.some(s => secret(s) && s.startUtf16 <= range.startUtf16 && s.endUtf16 >= range.endUtf16))
          spans.push(marker(body, range));
      }
      // Every enclosing projection needs the complete set of protected ranges,
      // including boundary insertions from later siblings.
      for (const [childId, range] of this.anchors) {
        if (range.owner !== owner) continue;
        const child = this.drafts.get(childId)!;
        const childMarkers = sliceMarkers(child.source.body, range, spans);
        if (childMarkers.some(s => s.startUtf16 === 0 && s.endUtf16 === child.source.body.length))
          child.source.isSecret = true;
        child.source.spans = childMarkers;
        if (child.source.isSecret && child.source.body.length)
          child.source.spans = [marker(child.source.body, { startUtf16: 0, endUtf16: child.source.body.length })];
      }
      parent.source = { ...parent.source, spans };
    } finally { this.syncing = false; }
    this.publish();
  }

  // The only projection exposed to rendering, search, Peeks and extension hooks.
  visible(id: string) {
    const source = this.drafts.get(id)?.source;
    if (!source || (this.privacy.narrow && this.excluded.has(id))) return;
    const [item] = prepareAuthorizedCanvasItems([{ ...source, spans: [] }], {
      scopes: this.privacy.narrow ? ['graph:read'] : ['graph:read', 'graph:read-secret'],
      streamerMode: this.privacy.streamer,
    });
    if (!item) return;
    if (!this.masked || !source.spans?.length) return item;
    const body = filterText({ plain_text: source.body, spans: (source.spans ?? []).map(s => ({
      span_id: s.spanId, start_utf16: s.startUtf16, end_utf16: s.endUtf16, label: s.label,
      start_unicode: s.startUnicode, end_unicode: s.endUnicode, is_secret: secret(s),
    })) }, this.masked).plain_text;
    return { ...item, body };
  }

  project(focus: string[]) {
    return [...this.drafts.keys()].flatMap(id => {
      if (this.anchors.has(id) && !focus.includes(id)) return [];
      return this.visible(id) ?? [];
    });
  }

  owned(owner: string) {
    return [...this.anchors].flatMap(([id, a]) => a.owner === owner && this.visible(id) ? [id] : []);
  }

  promote(owner: string, range: Range) {
    const parent = this.drafts.get(owner);
    if (!parent || this.masked || this.anchors.has(owner) || range.startUtf16 >= range.endUtf16) return;
    const existing = this.owned(owner).find(id => {
      const a = this.anchors.get(id)!;
      return a.startUtf16 === range.startUtf16 && a.endUtf16 === range.endUtf16;
    });
    if (existing) return existing;
    const source = parent.source;
    const id = crypto.randomUUID();
    const body = source.body.slice(range.startUtf16, range.endUtf16);
    const markers = sliceMarkers(body, range, source.spans ?? []);
    const isSecret = !!source.isSecret || markers.some(m => m.startUtf16 === 0 && m.endUtf16 === body.length);
    this.syncing = true;
    try { parent.edit(stream => stream.promote({ spanId: id, ...range, isSecret })); }
    finally { this.syncing = false; }
    // Keep inherited markers that only exist in the protected projection.
    parent.source.spans = [...source.spans ?? [], ...parent.source.spans?.filter(s => s.spanId === id) ?? []];
    this.anchors.set(id, { owner, ...range });
    if (this.excluded.has(owner)) this.excluded.add(id);
    this.add({ entityId: id, title: 'Promoted span', traits: ['span'], kind: 'note', body, isSecret,
      spans: isSecret ? [marker(body, { startUtf16: 0, endUtf16: body.length })] : markers });
    this.publish();
    return id;
  }

  linkRange(consumer: string, owner: string, range: Range): Result {
    if (!this.visible(consumer)) return unavailable;
    const id = this.promote(owner, range);
    return id ? this.transclude(consumer, id) : unavailable;
  }

  private graph() {
    const graph = new Map<string, string[]>();
    for (const link of this.links) {
      if (link.local) continue;
      const children = graph.get(link.consumer) ?? [];
      children.push(link.target);
      graph.set(link.consumer, children);
    }
    return graph;
  }

  transclude(consumer: string, via: string, input?: string, offset?: number): Result {
    if (this.masked || !this.visible(consumer) || !this.visible(via)) return unavailable;
    const graph = this.graph();
    const path = resolveContainerPath(via, graph);
    if (!path.ok || path.path.includes(consumer)) return cycle;
    graph.set(consumer, [...graph.get(consumer) ?? [], via]);
    if (!resolveCanonical(consumer, graph).ok) return cycle;
    const intermediates = new Set(path.path.slice(0, -1));
    for (const link of this.links) {
      if (!link.local && intermediates.has(link.consumer))
        for (const step of link.via ?? []) intermediates.add(step);
    }
    this.links.push({ id: crypto.randomUUID(), consumer, target: path.entityId, input, offset,
      via: [...intermediates] });
    this.publish();
    return { ok: true, entityId: path.entityId };
  }

  private visibleLink(link: Link) {
    return this.visible(link.target) && link.via?.every(id => this.visible(id)) !== false;
  }

  attachments(consumer: string) {
    if (!this.visible(consumer)) return [];
    return this.links.filter(l => l.consumer === consumer && this.visibleLink(l));
  }

  backlinks(id: string) {
    if (!this.visible(id)) return [];
    const targets = new Set([id, ...this.owned(id)]);
    return [...new Set(this.links.filter(l => !l.local && targets.has(l.target) &&
      l.consumer !== id && this.visibleLink(l) && this.visible(l.consumer)).map(l => l.consumer))];
  }

  private plainCopy(id: string): PlainCopy {
    const source = this.drafts.get(id)!.source;
    return { kind: 'plain', plainText: source.body, isSecret: !!source.isSecret || this.excluded.has(id),
      markers: (source.spans ?? []).filter(secret).map(({ startUtf16, endUtf16 }) =>
        ({ startUtf16, endUtf16, isSecret: true })) };
  }

  copy(id: string) {
    if (!this.visible(id)) return null;
    return encodeClipboard(id, this.plainCopy(id), this.masked);
  }

  paste(target: CanvasPasteTarget, payload: CanvasPastePayload): Result {
    const consumer = target.entityId;
    const input = target.kind === 'input' ? target.input : undefined;
    if (this.masked || !this.visible(consumer)) return unavailable;
    const offset = 'selection' in target ? target.selection?.startUtf16 : undefined;
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 ||
      offset > this.drafts.get(consumer)!.source.body.length)) return unavailable;
    if (payload.kind === 'live') return this.transclude(consumer, payload.entityId, input, offset);
    const id = crypto.randomUUID();
    const body = payload.plainText;
    this.add({ entityId: id, title: 'Local copy', kind: 'note', body, traits: ['copy'],
      isSecret: payload.isSecret, spans: payload.markers.filter(m => m.isSecret).map(m => marker(body, m)) });
    this.links.push({ id: crypto.randomUUID(), consumer, target: id, input, offset, local: true });
    this.publish();
    return { ok: true, entityId: id };
  }

  fork(linkId: string): Result {
    const link = this.links.find(l => l.id === linkId);
    if (!link || link.local || this.masked) return unavailable;
    this.links = this.links.filter(l => l.id !== linkId);
    const copy = this.plainCopy(link.target);
    if (link.via?.some(id => this.excluded.has(id) || this.drafts.get(id)?.source.isSecret))
      copy.isSecret = true;
    const selection = link.offset === undefined ? undefined : { startUtf16: link.offset, endUtf16: link.offset };
    return this.paste(link.input ? { kind: 'input', entityId: link.consumer, input: link.input }
      : { kind: 'center', entityId: link.consumer, selection }, copy);
  }

  remove(linkId: string) {
    if (this.masked || !this.links.some(l => l.id === linkId)) return;
    this.links = this.links.filter(l => l.id !== linkId);
    this.publish();
  }

  invalidated(id: string) {
    return !this.masked && this.invalidations.some(l => l.consumer === id);
  }

  private deletionState(id: string): DeletionState | undefined {
    if (this.masked || !this.visible(id) || this.anchors.has(id)) return;
    const owned = this.owned(id).map(child => {
      const { plainText, isSecret, markers } = this.plainCopy(child);
      return { id: child, text: plainText, isSecret, markers, revision: this.drafts.get(child)!.revision };
    });
    const targets = new Set([id, ...owned.map(item => item.id)]);
    return { containerId: id, prose: this.drafts.get(id)!.source.body, version: this.version,
      sourceRevision: this.drafts.get(id)!.revision, snapshotId: this.snapshotId, owned,
      references: this.links.filter(l => l.consumer !== id && targets.has(l.target)),
      standalone: [], tombstones: [], invalidations: [] };
  }

  inspectContainerDeletion(id: string) {
    const state = this.deletionState(id);
    return state && inspectDeletion(state, true);
  }

  commitContainerRetirement(id: string, impactToken: string, decisions: Record<string, DeletionDecision>) {
    const current = this.deletionState(id);
    if (!current) return 'unavailable';
    const result = deletionStep(current, { kind: 'commit', operation_id: crypto.randomUUID(), impactToken, decisions });
    if (result.status !== 'retired') return result.status;
    // Span streams already hold the resolved slice. Drop ownership before
    // removing the parent so the surviving IDs and mounted editors stay live.
    for (const child of current.owned) this.anchors.delete(child.id);
    const removed = new Set(result.state.tombstones);
    for (const target of removed) {
      this.drafts.delete(target);
      this.tombstones.add(target);
    }
    this.links = this.links.filter(link => {
      if (removed.has(link.consumer)) return false;
      if (!removed.has(link.target)) return true;
      this.invalidations.push(link);
      return false;
    });
    this.publish();
    return 'retired';
  }
}
