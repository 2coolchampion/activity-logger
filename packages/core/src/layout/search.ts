import { redactProjection, type ProjectedSpan } from '@activity-logger/text-stream/contract';
import { satisfiesScopes } from '../scopes.ts';
import { compareIds, timestamp } from './ranker.ts';
import type { Candidate, CompactDateBucket, SearchTraitCluster } from './types.ts';

export interface CanvasItem extends Candidate {
  title: string;
  body: string;
  traits: readonly (string | { name: string; isSecret: boolean })[];
  isSecret?: boolean;
  spans?: readonly ProjectedSpan[];
  titleSpans?: readonly ProjectedSpan[];
}
export interface CanvasAccess {
  scopes: readonly string[];
  streamerMode?: boolean;
  excludedEntityIds?: readonly string[];
}
const authorized = Symbol('authorized');
export interface AuthorizedCanvasItem extends Candidate {
  readonly [authorized]: true;
  title: string;
  body: string;
  traits: readonly string[];
}

const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const traitName = (value: string) => normalize(value).replace(/^#/, '');

export function prepareAuthorizedCanvasItems(items: readonly CanvasItem[], access: CanvasAccess): AuthorizedCanvasItem[] {
  if (!satisfiesScopes(access.scopes, ['graph:read'])) return [];
  const mask = access.streamerMode || !access.scopes.includes('graph:read-secret');
  const excluded = new Set(access.excludedEntityIds);
  function safe(plainText: string, spans: readonly ProjectedSpan[] = []) {
    return mask && spans.length ? redactProjection({ plainText, spans: [...spans] }).plainText : plainText;
  }
  const result: AuthorizedCanvasItem[] = [];
  for (const item of items) {
    if (excluded.has(item.entityId) || (mask && item.isSecret)) continue;
    const traits = item.traits.flatMap(t => typeof t === 'string' ? [t] : mask && t.isSecret ? [] : [t.name]);
    if (mask && item.traits.some(t => traitName(typeof t === 'string' ? t : t.name) === 'secret')) continue;
    // Allowlist fields. Never forward labels, anchors, snapshots or cached snippets.
    const { entityId, kind, updatedAtMs, pinned, fresh, aspectRatio, minWidth, minHeight } = item;
    result.push({
      entityId, kind, updatedAtMs, pinned, fresh, aspectRatio, minWidth, minHeight, traits,
      title: safe(item.title, item.titleSpans), body: safe(item.body, item.spans),
      [authorized]: true,
    });
  }
  return result;
}

export function searchCanvas(items: readonly AuthorizedCanvasItem[], query: string) {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  const groups = new Map<string, string[]>();
  const hits = items.filter(item => {
    const traits = item.traits.map(traitName);
    const text = normalize([item.title, item.body, ...traits].join('\n'));
    const matches = tokens.every(token => {
      if (token.startsWith('trait:')) return traits.includes(token.slice(6));
      if (token.startsWith('#')) return traits.includes(token.slice(1));
      if (token.startsWith('kind:')) return item.kind === token.slice(5);
      if (token === 'is:pinned') return item.pinned;
      return text.includes(token);
    });
    if (!matches) return false;
    // One placement per entity. Prefer the requested facet over its primary Trait.
    const key = traits.find(t => tokens.includes('#' + t) || tokens.includes('trait:' + t)) ?? traits[0] ?? 'other';
    const ids = groups.get(key) ?? [];
    ids.push(item.entityId);
    groups.set(key, ids);
    return true;
  });
  const clusters: SearchTraitCluster[] = [...groups].sort(([a], [b]) => compareIds(a, b))
    .map(([key, entityIds]) => ({ key, entityIds }));
  return { hits, clusters };
}

export function compactDateBuckets(items: readonly AuthorizedCanvasItem[], nowMs: number, timeZone: string): CompactDateBucket[] {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  // Count calendar days even across a 23- or 25-hour local day.
  function day(ms: number) {
    const [month, date, year] = formatter.format(ms).split('/').map(Number);
    return Date.UTC(year!, month! - 1, date!) / 86400000;
  }
  const today = day(nowMs);
  const groups = { today: [], 'last-7-days': [], all: [] } as Record<CompactDateBucket['key'], string[]>;
  for (const item of [...items].sort((a, b) => timestamp(b) - timestamp(a) || compareIds(a.entityId, b.entityId))) {
    const ms = timestamp(item);
    const age = Number.isFinite(ms) ? today - day(ms) : Infinity;
    groups[age === 0 ? 'today' : age > 0 && age < 7 ? 'last-7-days' : 'all'].push(item.entityId);
  }
  return (['today', 'last-7-days', 'all'] as const).map(key => ({ key, entityIds: groups[key] }));
}
