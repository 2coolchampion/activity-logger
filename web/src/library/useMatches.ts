import { searchCanvas, type AuthorizedCanvasItem } from '@activity-logger/core/layout';
import { related } from './offline-search';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SearchHit, LibraryItem } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { facetToken, facets } from './projection';
import { splitQuery } from './search';
import { libraryClient } from './client';

const none: SearchHit[] = [];

export function currentHits(hits: SearchHit[], items: Map<string, LibraryItem>) {
  return hits.filter(hit => {
    const item = items.get(hit.entity_id);
    return item && item.revision === hit.revision && item.kind === hit.kind &&
      item.source_ids.length === hit.source_ids.length && item.source_ids.every((id, i) => id === hit.source_ids[i]);
  });
}

export function useMatches(library: Library, masked: boolean, query: string, focus?: string, suspended = false) {
  // Suppress a pending live debounce without discarding the previous matches
  // or triggering a new search on return from a rehearsal.
  const paused = useRef(suspended);
  useLayoutEffect(() => { paused.current = suspended; }, [suspended]);
  const { terms, filters } = splitQuery(query);
  const [result, setResult] = useState<{ key: string; snapshot: Library; hits: SearchHit[] }>();
  const key = JSON.stringify([query, focus]);
  useEffect(() => {
    setResult(undefined);
    if (!library.online || masked || (query ? !terms || terms.length > 512 : !focus || !library.byId.has(focus))) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (paused.current) return;
      const api = libraryClient(controller.signal, library.refresh);
      try {
        const names = filters.toLowerCase().split(' ').map(value => value.replace(/^(#|trait:)/, ''));
        const facet = filters && library.items.flatMap(facets).find(value => names.includes(facetToken(value)));
        const { hits } = query
          ? await api.invoke('hybrid_search', {
            query: terms, limit: 50, ...(facet ? { facet } : {}), include_turns: /(?:^| )(#|trait:)turn( |$)/i.test(filters),
          })
          : await api.invoke('recommend', { entity_id: focus!, limit: 50 });
        if (!controller.signal.aborted)
          setResult({ key, snapshot: library, hits: currentHits(hits, library.byId) });
      } catch { /* Local search remains available. */ }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [library, key, terms, filters, focus, query, masked]);
  return !masked && result?.key === key && result.snapshot === library ? result.hits : none;
}

const empty: string[] = [];

export function useOfflineMatches(library: Library, masked: boolean, query: string,
  candidates: readonly AuthorizedCanvasItem[]) {
  const { terms, filters } = splitQuery(query);
  const [result, setResult] = useState<{
    snapshot: Library; query: string; candidates: readonly AuthorizedCanvasItem[]; ids: string[];
  }>();
  const index = !masked && !library.online && !library.refreshing && library.offline?.index;
  useEffect(() => {
    setResult(undefined);
    if (!index || !terms || terms.length > 512) return;
    const timer = setTimeout(() => {
      if (navigator.onLine || library.expires <= Date.now()) return;
      try {
        const eligible = new Set(searchCanvas(candidates, filters).hits.map(item => item.entityId));
        const ids = related(index, terms, eligible);
        setResult({ snapshot: library, query, candidates, ids });
      } catch { /* Keep the immediate lexical matches. */ }
    }, 80);
    return () => clearTimeout(timer);
  }, [index, library, query, terms, filters, candidates]);
  return index && !navigator.onLine && library.expires > Date.now() &&
    result?.snapshot === library && result.query === query && result.candidates === candidates ? result.ids : empty;
}
