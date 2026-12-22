import { compareEntities, type Entity } from '../graph.ts';
import type { CompactDateBucket, SearchTraitCluster } from './types.ts';

const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const traitName = (value: string) => normalize(value).replace(/^#/, '');

export function searchCanvas(items: readonly Entity[], query: string) {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  const groups = new Map<string, string[]>();
  const hits = items.toSorted(compareEntities).filter(item => {
    const traits = item.traits.map(t => traitName(t.name));
    const text = normalize([item.title, item.body, ...traits].join('\n'));
    const matches = tokens.every(token => {
      if (token.startsWith('trait:')) return traits.includes(token.slice(6));
      if (token.startsWith('#')) return traits.includes(token.slice(1));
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
  const clusters: SearchTraitCluster[] = [...groups.keys()].sort()
    .map(key => ({ key, entityIds: groups.get(key)! }));
  return { hits, clusters };
}

export function compactDateBuckets(items: readonly Entity[], nowMs: number, timeZone: string): CompactDateBucket[] {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  // Count calendar days even across a 23- or 25-hour local day.
  function day(ms: number) {
    const [month, date, year] = formatter.format(ms).split('/').map(Number);
    return Date.UTC(year!, month! - 1, date!) / 86400000;
  }
  const today = day(nowMs);
  const groups = { today: [], 'last-7-days': [], all: [] } as Record<CompactDateBucket['key'], string[]>;
  for (const item of items.toSorted(compareEntities)) {
    const ms = item.updatedAtMs ?? -Infinity;
    const age = Number.isFinite(ms) ? today - day(ms) : Infinity;
    groups[age === 0 ? 'today' : age > 0 && age < 7 ? 'last-7-days' : 'all'].push(item.entityId);
  }
  return (['today', 'last-7-days', 'all'] as const).map(key => ({ key, entityIds: groups[key] }));
}
