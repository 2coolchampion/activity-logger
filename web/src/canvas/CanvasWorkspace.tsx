import { useCanvasPresence } from '../presence/useCanvasPresence';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState,
  type CSSProperties } from 'react';
import {
  centerOriginLayoutEngine, compactDateBuckets, rankCandidates,
  type AuthorizedCanvasItem, type CoOpenAffinity, type LayoutPlacement, type LayoutResult,
} from '@activity-logger/core/layout';
import { readPrivacy, togglePrivacy, type CanvasPrivacy } from './privacy';
import { initialState, navigate } from './navigation';
import { PeekStack, usePeeks } from './PeekStack';
import './canvas.css';
import type { Library } from '../library/LibraryGate';
import { LibraryTools, SourceContent } from '../library/LibraryTools';
import { SourceSticker } from '../library/Candy';
import { mergeSearch } from '../library/search';
import { useMatches, useOfflineMatches } from '../library/useMatches';

function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}
const dateLabels = new Map([['today', 'Today'], ['last-7-days', 'Last 7 Days'], ['all', 'All']]);

export default function CanvasWorkspace({ library }: { library: Library }) {
  const [state, dispatch] = useReducer(navigate, {
    ...initialState, focusIds: library.cards.slice(0, 1).map(item => item.entityId),
  });
  const { mode, query, focusIds } = state;
  const [privacy, setPrivacy] = useState(() => readPrivacy());
  const { streamer, narrow } = privacy;
  const [storageError, setStorageError] = useState(false);
  const masked = streamer || narrow;
  const [nowMs] = useState(Date.now);
  const peeks = usePeeks();
  const [history, setHistory] = useState<CoOpenAffinity[]>();
  const [historyWrites, setHistoryWrites] = useState(0);
  const [pendingHistory, setPendingHistory] = useState<CoOpenAffinity[]>();
  useEffect(() => {
    if (historyWrites || !pendingHistory) return;
    const timer = setTimeout(() => {
      setHistory(pendingHistory);
      setPendingHistory(undefined);
    }, 150);
    return () => clearTimeout(timer);
  }, [historyWrites, pendingHistory]);
  const [viewport, resize] = useState({ width: 0, height: 0, chPx: 9 });
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const lastControl = useRef<{ id: string; element: HTMLElement } | null>(null);
  const previous = useRef<LayoutResult | null>(null);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      const el = stage.current!;
      resize({ width: el.clientWidth, height: el.clientHeight, chPx: ruler.current!.offsetWidth / 10 });
    });
    observer.observe(stage.current!);
    return () => observer.disconnect();
  }, []);
  const activeLibrary = useRef(library);
  useLayoutEffect(() => {
    activeLibrary.current = library;
    setPendingHistory(undefined);
    setHistory(library.history);
  }, [library]);

  function search() {
    input.current?.focus();
    input.current?.select();
  }
  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (e.isComposing) return;
      const key = e.key.toLowerCase();
      const target = e.target as HTMLElement;
      if ((e.metaKey || e.ctrlKey) && key === 'k') search();
      else if (key === 'escape') {
        if (peeks.path.length) peeks.move('escape');
        else dispatch({ type: 'escape' });
      }
      else if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
        ((key === 'tab' && target === input.current) ||
         (key === 'l' && !target.isContentEditable && !target.matches('input,textarea'))))
        dispatch({ type: 'toggle' });
      else return;
      e.preventDefault();
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [peeks]);
  const items = useMemo(() => narrow ? [] : library.cards, [narrow, library.cards]);
  const byId = useMemo(() => new Map(items.map(item => [item.entityId, item])), [items]);
  const [selected, select] = useState<string>();
  const [pins, pin] = useState<string[]>([]);
  const [libraryFilter, setLibraryFilter] = useState('');
  const [opening, openAfterSync] = useState<string>();
  useLayoutEffect(() => {
    if (library.refreshing) return;
    if (query && query === libraryFilter &&
        !items.some(item => item.traits.includes(query.slice(1)))) {
      setLibraryFilter('');
      dispatch({ type: 'escape' });
    }
    peeks.move({ allowed: id => byId.has(id) });
    pin(ids => ids.filter(id => byId.has(id)));
    if (selected && !byId.has(selected)) select(undefined);
    if (opening && byId.has(opening)) {
      dispatch({ type: 'promote', id: opening });
      openAfterSync(undefined);
    } else if (focusIds.some(id => !byId.has(id)) || (!focusIds.length && items.length))
      dispatch({ type: 'privacy', allowed: [...byId.keys()] });
  }, [library, opening, narrow]);
  const matches = useMatches(library, masked, query, focusIds.at(-1));
  useLayoutEffect(() => {
    stage.current?.scrollTo(0, 0);
    const control = lastControl.current;
    if (mode !== 'focus' || !control) return;
    const { id, element } = control;
    if (!element.isConnected || !focusIds.includes(id) || !byId.has(id)) {
      lastControl.current = null;
      return;
    }
    element.focus();
  }, [state, mode, focusIds]);

  const ranking = useMemo(() => {
    const similarity = new Map(matches.map(hit => [hit.entity_id, hit.similarity]));
    return rankCandidates({
      items: items.map(item => ({ ...item, pinned: pins.includes(item.entityId),
        similarity: similarity.get(item.entityId) })),
      focusIds, edges: library.edges, coOpenAffinities: masked ? [] : history ?? [], nowMs,
    });
  }, [items, focusIds, history, nowMs, library, matches, pins, masked]);
  const candidates = useMemo(() => items.filter(item =>
      item.traits[0] !== 'turn' || /(?:^|\s)(#|trait:)turn(?:\s|$)/i.test(query))
      .map(item => ({ ...item, pinned: pins.includes(item.entityId) })),
    [items, query, pins]);
  const offline = useOfflineMatches(library, masked, query, candidates);
  const results = useMemo(() => {
    const { hits, clusters } = mergeSearch(candidates, query, matches.map(hit => hit.entity_id), offline);
    const buckets = mode === 'compact-list'
      ? compactDateBuckets(hits, nowMs, Intl.DateTimeFormat().resolvedOptions().timeZone) : [];
    return { clusters, buckets, count: hits.length };
  }, [candidates, query, mode, nowMs, matches, offline]);
  const layout = useMemo(() => centerOriginLayoutEngine({
    viewport, focusIds, mode, rankedCandidates: ranking, previousLayout: previous.current,
    searchClusters: results.clusters, compactBuckets: results.buckets,
  }), [viewport, focusIds, mode, ranking, results]);
  useLayoutEffect(() => {
    if (mode === 'focus' && !library.refreshing) previous.current = layout;
  }, [mode, layout]);
  const { placements } = layout;
  const active = mode === 'focus' ? undefined : placements.find(p => p.entityId === selected);
  useLayoutEffect(() => {
    if (!active || mode === 'focus') return;
    const el = stage.current!;
    if (active.y < el.scrollTop || active.y + active.height > el.scrollTop + el.clientHeight)
      el.scrollTop = active.y - 40;
  }, [active, mode]);
  const centers = (mode === 'focus' ? placements : previous.current?.placements ?? [])
    .filter(p => p.slot === 'center' && byId.has(p.entityId));
  const groups = mode === 'compact-list' ? results.buckets : results.clusters;
  const first = new Map(groups.map(g => [g.entityIds[0], g]));
  const visible = placements.filter(p => p.slot !== 'center' && byId.has(p.entityId) &&
    p.y + p.height >= scroll.y && p.y - 36 <= scroll.y + viewport.height &&
    p.x + p.width >= scroll.x && p.x <= scroll.x + viewport.width);
  const extent = placements.reduce((end, p) => Math.max(end, p.y + p.height + 16), 0);

  useCanvasPresence({
    state, masked, peek: peeks.path.at(-1),
    graph: byId,
    enabled: library.actions.includes('read_skill'),
    visible: [...(mode === 'focus' ? centers : []), ...visible].map(p => p.entityId),
    focus(ids) {
      lastControl.current = null;
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      dispatch({ type: 'remote', ids });
    },
  });

  function promote(id: string) {
    lastControl.current = null;
    const partner = focusIds.at(-1);
    if (library.refreshing) return;
    if (!masked && partner && byId.has(partner) && !focusIds.includes(id)) {
      setHistoryWrites(count => count + 1);
      void library.pair(partner, id)
        .then(pairs => {
          if (activeLibrary.current === library) setPendingHistory(pairs);
        }, () => {})
        .finally(() => setHistoryWrites(count => count - 1));
    }
    dispatch({ type: 'promote', id });
  }
  function changePrivacy(key: keyof CanvasPrivacy) {
    library.setOfflineSearch(false);
    const saved = togglePrivacy(privacy, key, next => {
      lastControl.current = null;
      previous.current = null;
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      setPrivacy(next);
      const allowed = next.narrow ? [] : library.cards;
      select(undefined);
      dispatch({ type: 'privacy', allowed: allowed.map(item => item.entityId) });
    });
    setStorageError(!saved);
  }

  function sticker(item: AuthorizedCanvasItem) {
    return <SourceSticker library={library} item={library.byId.get(item.entityId)!} masked={masked} />;
  }
  function content(item: AuthorizedCanvasItem) {
    return <SourceContent library={library} item={library.byId.get(item.entityId)!} masked={masked}
      open={peeks.open} filter={filter} />;
  }
  function filter(value: string, fromLibrary = true) {
    setLibraryFilter(fromLibrary ? value : '');
    select(undefined);
    dispatch({ type: 'query', value });
  }
  return <>
    <nav aria-label="Canvas tools">
      <button onClick={search}>Search <kbd>⌘ K</kbd></button>
      <input ref={input} aria-label="Search canvas" placeholder="Search notes, #traits, is:pinned…"
        value={library.refreshing && libraryFilter === query ? '' : query}
        autoComplete="off" spellCheck={false} onChange={e => filter(e.target.value, false)}
        onKeyDown={e => {
          if (mode === 'focus' || e.nativeEvent.isComposing || !placements.length) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const index = active ? active.order + (e.key === 'ArrowDown' ? 1 : -1) : e.key === 'ArrowDown' ? 0 : -1;
            select(placements[(index + placements.length) % placements.length].entityId);
          } else if (e.key === 'Enter') {
            const id = (active ?? placements[0]).entityId;
            if (e.shiftKey) peeks.open(id);
            else promote(id);
          } else return;
          e.preventDefault();
        }} />
      <button aria-pressed={mode === 'compact-list'} onClick={() => dispatch({ type: 'toggle' })}>Compact list</button>
      <button aria-pressed={streamer} onClick={() => changePrivacy('streamer')}>Streamer Mode</button>
      <button aria-pressed={narrow} onClick={() => changePrivacy('narrow')}>Narrow access</button>
      <LibraryTools library={library} masked={masked} filter={filter} open={openAfterSync} />
    </nav>
    <div className="canvas-stage" ref={stage} data-mode={mode} data-ready={!!history && viewport.width > 0}
      data-viewport-width={viewport.width} data-viewport-height={viewport.height}
      data-history-pending={!history || historyWrites > 0 || !!pendingHistory}
      onScroll={e => setScroll({ x: e.currentTarget.scrollLeft, y: e.currentTarget.scrollTop })}>
      <span className="canvas-ruler" ref={ruler} />
      <div className="canvas-plane" style={{ height: extent }}>
        <div hidden={mode !== 'focus'}>
          {centers.map(p => {
            const item = byId.get(p.entityId)!;
            return <section key={item.entityId} data-entity={item.entityId} data-slot="center"
              className="canvas-tile center" style={position(p)}
              onFocus={e => {
                lastControl.current = { id: item.entityId, element: e.target };
              }}>
              <header>
                <small>#{item.traits[0]}</small>
                {sticker(item)}
                <button aria-pressed={pins.includes(item.entityId)} onClick={() => pin(ids => ids.includes(item.entityId)
                  ? ids.filter(id => id !== item.entityId) : [...ids, item.entityId])}>Pin</button>
                {centers.length > 1 && <button aria-label={'Close ' + item.title}
                  onClick={() => dispatch({ type: 'close', id: item.entityId })}>×</button>}
              </header>
              <h2>{item.title}</h2>
              {content(item)}
            </section>;
          })}
        </div>
        {mode === 'focus' && !items.length && <p role="status">{library.refreshing ? 'Refreshing…'
          : streamer ? 'Hidden in Streamer Mode' : narrow ? 'Hidden by Narrow access' : 'Import a source to get started.'}</p>}
        {mode !== 'focus' && !results.count && <p role="status">No matches</p>}
        {visible.map(p => {
          const item = byId.get(p.entityId)!;
          const group = p.groupKey && first.get(p.entityId);
          return <div key={item.entityId} className={'canvas-tile ' + p.lod} style={position(p)}
            data-slot={p.slot} data-lod={p.lod} data-entity={item.entityId}>
            {group && <h2>{mode === 'compact-list' ? dateLabels.get(group.key) : '#' + group.key} · {group.entityIds.length}</h2>}
            <button data-active={active === p} title={p.lod === 'candy' ? item.title : undefined}
              onClick={() => promote(p.entityId)}
              onContextMenu={e => { e.preventDefault(); peeks.open(item.entityId); }}>
              {p.lod === 'candy' ? <>
                {sticker(item)}
                <span className="candy-title">{item.title}</span>
              </> : <>
                <small>#{item.traits[0]}</small>
                <strong>{item.title}</strong>
                {p.lod === 'card' && <span>{item.body.slice(0, 130)}</span>}
              </>}
            </button>
            {p.lod === 'card' &&
              <div className="card-sticker">{sticker(item)}</div>}
          </div>;
        })}
      </div>
    </div>
    <PeekStack peeks={peeks} items={peeks.path.flatMap(id => byId.get(id) ?? [])} promote={promote}>
      {content}
    </PeekStack>
    <footer>
      <span>{library.refreshing ? 'Checking sync…' : library.online ? 'Synced · Online' : 'Offline · Cached copy'}
        {streamer && ' · Streamer Mode'}</span>
      {storageError && <span role="alert">Privacy change applies here only. Could not save the tab setting.</span>}
    </footer>
  </>;
}
