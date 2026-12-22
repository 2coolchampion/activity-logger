import type { Entity } from '@activity-logger/core';
import { searchCanvas } from '@activity-logger/core/layout';

export function alongsidePicker(focusIds: string[], rows: ReadonlyMap<string, Entity>) {
  const available = focusIds.length === 1 && rows.has(focusIds[0]);
  const accepts = (id: string) => available && id !== focusIds[0] && rows.has(id);
  const results = (query: string) => searchCanvas([...rows.values()], query).hits.filter(item => accepts(item.entityId));
  return { available, accepts, results };
}

// navigate('alongside') appends the new pane on the right.
export function AlongsideButton({ open }: { open: () => void }) {
  return <button type="button" className="open-alongside" aria-label="Open alongside"
    onClick={event => { event.stopPropagation(); open(); }}>
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.4" aria-hidden="true">
      <rect x="1.5" y="3" width="17" height="14" rx="2.5" />
      <path d="M10 3v14" />
      <path className="split-right" stroke="none" d="M10.7 3.7H16a1.8 1.8 0 0 1 1.8 1.8v9a1.8 1.8 0 0 1-1.8 1.8h-5.3Z" />
    </svg>
    <span aria-hidden="true">Open alongside</span>
  </button>;
}
