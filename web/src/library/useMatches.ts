import { useEffect, useState } from 'react';
import type { Phase2Hit, Phase2Item } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { facetToken, facets } from './projection';
import { splitQuery } from './search';
import { libraryClient } from './client';

const none: Phase2Hit[] = [];

export function currentHits(hits: Phase2Hit[], items: Map<string, Phase2Item>) {
  return hits.filter(hit => {
    const item = items.get(hit.entity_id);
    return item && item.revision === hit.revision && item.kind === hit.kind &&
      item.source_ids.length === hit.source_ids.length && item.source_ids.every((id, i) => id === hit.source_ids[i]);
  });
}

export function useMatches(library: Library | undefined, masked: boolean, query: string, focus?: string) {
  const { terms, filters } = splitQuery(query);
  const [result, setResult] = useState<{ key: string; snapshot: Library; hits: Phase2Hit[] }>();
  const key = JSON.stringify([query, focus]);
  useEffect(() => {
    setResult(undefined);
    if (!library?.online || masked || (query ? !terms || terms.length > 512 : !focus || !library.byId.has(focus))) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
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
