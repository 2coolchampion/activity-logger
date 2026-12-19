import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';
import type { Summary } from '../goals/goalNavigation';
import { mergeSearch } from '../library/search';

// The command depends on the open slot, never the previous Search selection.
// Peek, nearby tiles, Search and the dedicated picker share target eligibility.
export function alongsidePicker(focusIds: string[], rows: ReadonlyMap<string, Summary>, enabled: boolean) {
  const available = enabled && focusIds.length === 1 && rows.has(focusIds[0]);
  const accepts = (id: string) => available && id !== focusIds[0] && rows.get(id)?.kind === 'source';
  function results(items: readonly AuthorizedCanvasItem[], query: string) {
    return mergeSearch(items, query, []).hits.flatMap(({ entityId }) =>
      accepts(entityId) ? [rows.get(entityId)!] : []);
  }
  return { available, accepts, results };
}

export function NearbyAlongside({ eligible, compact, open }: {
  eligible: boolean; compact: boolean; open: () => void;
}) {
  if (!eligible) return null;
  return <button className="tile-alongside" aria-label="Open alongside" title="Open alongside" onClick={open}>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
      <rect x="1" y="2" width="14" height="12" rx="2" /><path d="M8 2v12" />
    </svg>
    {!compact && 'Open alongside'}
  </button>;
}
