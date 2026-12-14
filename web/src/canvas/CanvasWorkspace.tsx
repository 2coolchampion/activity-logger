import { useCanvasPresence } from '../presence/useCanvasPresence';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState,
  type CSSProperties, type ReactNode } from 'react';
import {
  centerOriginLayoutEngine, compactDateBuckets, rankCandidates,
  type AuthorizedCanvasItem, type CoOpenAffinity, type LayoutEngine, type LayoutPlacement, type LayoutResult,
} from '@activity-logger/core/layout';
import { readPrivacy, togglePrivacy, type CanvasPrivacy } from './privacy';
import { coOpenHistory } from './co-open-store';
import { edges, initialState, navigate } from './journal';
import { connectJournal, type CanvasJournal } from './canvas-journal';
import { HybridStore } from './hybrid-store';
import { Attachments, HybridContent } from './HybridContent';
import { PeekStack, usePeeks, type PeekExtensionHooks } from './PeekStack';
import { DeletionImpactDialog, type Impact } from './DeletionImpactDialog';
import { useSpatialClipboard } from './useSpatialClipboard';
import type { FocusedInputPasteContract } from './clipboard';
import { CandyControls, TileSticker } from '../candy/CandyControls';
import { RegisteredApp } from '../mini-apps/registry';
import './canvas.css';
import LibraryGate, { type Library } from '../library/LibraryGate';
import { LibraryTools, SourceContent } from '../library/LibraryTools';
import { SourceSticker } from '../library/Candy';
import { mergeSearch } from '../library/search';
import { discardIndex } from '../library/cache';
import { useMatches, useOfflineMatches } from '../library/useMatches';

type RenderHook = (item: AuthorizedCanvasItem) => ReactNode;
export interface CanvasExtensionHooks extends PeekExtensionHooks, FocusedInputPasteContract {
  renderDeletionFooter?: (impact: Impact) => ReactNode;
  layoutEngine?: LayoutEngine;
  renderFocusControls?: RenderHook;
  renderCardFooter?: RenderHook;
  renderCandy?: RenderHook;
  onSelectEntity?: (entityId: string) => void;
  onPromoteToFocus?: (entityId: string) => void;
}

function measure<T>(action: () => T) {
  const start = performance.now();
  const value = action();
  return { value, ms: performance.now() - start };
}

function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}
const dateLabels = new Map([['today', 'Today'], ['last-7-days', 'Last 7 Days'], ['all', 'All']]);

export default function CanvasWorkspace(hooks: CanvasExtensionHooks) {
  const privateLibrary = new URLSearchParams(location.search).get('phase2') === '1';
  const [journal, setJournal] = useState<CanvasJournal>();
  const [generation, remote] = useReducer(n => n + 1, 0);
  const [, redraw] = useReducer(n => n + 1, 0);
  const [warning, warn] = useState('');
  useEffect(() => {
    if (privateLibrary) return;
    const connection = connectJournal(readPrivacy(), redraw, remote, warn);
    void connection.then(setJournal, () => warn('Could not open the saved canvas.'));
    return () => { void connection.then(session => session.close(), () => {}); };
  }, []);
  if (privateLibrary) {
    return <LibraryGate>{library =>
      <Canvas key={library.session} hooks={hooks} generation={0} library={library} />
    }</LibraryGate>;
  }
  return <>
    {warning && <p role="alert">{warning}</p>}
    {journal && <Canvas hooks={hooks} journal={journal} generation={generation} />}
  </>;
}

function Canvas({ hooks, journal, generation, library }: {
  library?: Library;
  hooks: CanvasExtensionHooks; journal?: CanvasJournal; generation: number;
}) {
  const engine = hooks.layoutEngine ?? centerOriginLayoutEngine;
  const [state, dispatch] = useReducer(navigate, library
    ? { ...initialState, focusIds: library.cards.slice(0, 1).map(item => item.entityId) } : initialState);
  const { mode, query, focusIds } = state;
  const [privacy, setPrivacy] = useState(() => readPrivacy());
  const { streamer, narrow } = privacy;
  const [storageError, setStorageError] = useState(false);
  const masked = streamer || narrow;
  const [nowMs] = useState(Date.now);
  // Graph projections never enter the writable demo journal or its clipboard.
  const [store] = useState(() => journal?.store ?? new HybridStore([], privacy, () => {}));
  const drafts = store.drafts;
  const peeks = usePeeks(hooks);
  const clipboard = useSpatialClipboard(store, hooks);
  const [retiring, retire] = useState<string>();
  const controls = { store, open: peeks.open, copy: clipboard.copy, retire };
  function miniApp(item: AuthorizedCanvasItem) {
    return item.kind === 'mini-app' && <RegisteredApp traits={item.traits} host={item.entityId}
      store={store} open={peeks.open} />;
  }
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
    if (library) {
      setPendingHistory(undefined);
      setHistory(library.history);
    } else void coOpenHistory().then(setHistory, () => setHistory([]));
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
        else if (retiring) retire(undefined);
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
  }, [peeks, retiring]);
  // Sample edited projections on navigation. Never index the private draft map.
  const preview = useMemo(() => measure(() => {
    const items = library ? (narrow ? [] : library.cards) : store.project(focusIds);
    return { items, byId: new Map(items.map(item => [item.entityId, item])) };
  }), [store, streamer, narrow, state, generation, library]);
  const { items, byId } = preview.value;
  const [selected, select] = useState<string>();
  const [pins, pin] = useState<string[]>([]);
  const [libraryFilter, setLibraryFilter] = useState('');
  const [opening, openAfterSync] = useState<string>();
  useLayoutEffect(() => {
    if (library?.refreshing) return;
    if (library && query && query === libraryFilter &&
        !items.some(item => item.traits.includes(query.slice(1)))) {
      setLibraryFilter('');
      dispatch({ type: 'escape' });
    }
    peeks.move({ allowed: id => byId.has(id) });
    if (retiring && !byId.has(retiring)) retire(undefined);
    if (library) {
      pin(ids => ids.filter(id => byId.has(id)));
      if (selected && !byId.has(selected)) select(undefined);
    }
    if (opening && byId.has(opening)) {
      dispatch({ type: 'promote', id: opening });
      openAfterSync(undefined);
    } else if (focusIds.some(id => !byId.has(id)) || (!focusIds.length && items.length))
      dispatch({ type: 'privacy', allowed: [...byId.keys()] });
  }, [generation, library, opening, narrow]);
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
    // ProseMirror restores its own selection. Other center controls use native focus.
    const editor = element.matches('.ProseMirror') && drafts.get(id)?.focus;
    if (editor) editor();
    else element.focus();
  }, [state, mode, focusIds, drafts]);

  const ranking = useMemo(() => measure(() => {
    const similarity = new Map(matches.map(hit => [hit.entity_id, hit.similarity]));
    return rankCandidates({
      items: library ? items.map(item => ({ ...item, pinned: pins.includes(item.entityId),
        similarity: similarity.get(item.entityId) })) : items,
      focusIds, edges: library?.edges ?? edges, coOpenAffinities: library && masked ? [] : history ?? [], nowMs,
    });
  }), [items, focusIds, history, nowMs, library, matches, pins, masked]);
  const candidates = useMemo(() => library ? items.filter(item =>
      item.traits[0] !== 'turn' || /(?:^|\s)(#|trait:)turn(?:\s|$)/i.test(query))
      .map(item => ({ ...item, pinned: pins.includes(item.entityId) })) : items,
    [library, items, query, pins]);
  const offline = useOfflineMatches(library, masked, query, candidates);
  const results = useMemo(() => measure(() => {
    const { hits, clusters } = mergeSearch(candidates, query, matches.map(hit => hit.entity_id), offline);
    const buckets = mode === 'compact-list'
      ? compactDateBuckets(hits, nowMs, Intl.DateTimeFormat().resolvedOptions().timeZone) : [];
    return { clusters, buckets, count: hits.length };
  }), [candidates, query, mode, nowMs, matches, offline]);
  const layout = useMemo(() => measure(() => engine({
    viewport, focusIds, mode, rankedCandidates: ranking.value, previousLayout: previous.current,
    searchClusters: results.value.clusters, compactBuckets: results.value.buckets,
  })), [engine, viewport, focusIds, mode, ranking, results]);
  useLayoutEffect(() => {
    if (mode === 'focus' && !library?.refreshing) previous.current = layout.value;
  }, [mode, layout]);
  const { placements } = layout.value;
  const active = mode === 'focus' ? undefined : placements.find(p => p.entityId === selected);
  useLayoutEffect(() => {
    if (!active || mode === 'focus') return;
    const el = stage.current!;
    if (active.y < el.scrollTop || active.y + active.height > el.scrollTop + el.clientHeight)
      el.scrollTop = active.y - 40;
  }, [active, mode]);
  const centers = (mode === 'focus' ? placements : previous.current?.placements ?? [])
    .filter(p => p.slot === 'center' && byId.has(p.entityId));
  const groups = mode === 'compact-list' ? results.value.buckets : results.value.clusters;
  const first = new Map(groups.map(g => [g.entityIds[0], g]));
  const visible = placements.filter(p => p.slot !== 'center' && byId.has(p.entityId) &&
    p.y + p.height >= scroll.y && p.y - 36 <= scroll.y + viewport.height &&
    p.x + p.width >= scroll.x && p.x <= scroll.x + viewport.width);
  const extent = placements.reduce((end, p) => Math.max(end, p.y + p.height + 16), 0);

  useCanvasPresence({
    state, store, masked, peek: peeks.path.at(-1),
    graph: library && byId,
    phase3: library?.actions.includes('read_skill'),
    visible: [...(mode === 'focus' ? centers : []), ...visible].map(p => p.entityId),
    focus(ids) {
      if (retiring) return;
      lastControl.current = null;
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      dispatch({ type: 'remote', ids });
    },
  });

  function promote(id: string) {
    lastControl.current = null;
    hooks.onSelectEntity?.(id);
    hooks.onPromoteToFocus?.(id);
    const partner = focusIds.at(-1);
    if (library?.refreshing) return;
    if ((!library || !masked) && partner && byId.has(partner) && !focusIds.includes(id)) {
      setHistoryWrites(count => count + 1);
      void (library ? library.pair(partner, id) : coOpenHistory([partner, id]))
        .then(pairs => {
          if (activeLibrary.current === library) setPendingHistory(pairs);
        }, () => {})
        .finally(() => setHistoryWrites(count => count - 1));
    }
    dispatch({ type: 'promote', id });
  }
  function changePrivacy(key: keyof CanvasPrivacy) {
    if (library) library.setOfflineSearch(false);
    else void discardIndex().catch(() => setStorageError(true));
    const saved = togglePrivacy(privacy, key, next => {
      lastControl.current = null;
      previous.current = null;
      document.getSelection()?.removeAllRanges();
      clipboard.reset();
      retire(undefined);
      store.restrict(next);
      peeks.move({ allowed: id => !!store.visible(id) });
      setPrivacy(next);
      const allowed = library ? (next.narrow ? [] : library.cards) : store.project(focusIds);
      select(undefined);
      dispatch({ type: 'privacy', allowed: allowed.map(item => item.entityId) });
    });
    setStorageError(!saved);
  }

  function sticker(item: AuthorizedCanvasItem) {
    return library ? <SourceSticker library={library} item={library.byId.get(item.entityId)!} masked={masked} />
      : <TileSticker item={item} masked={masked} />;
  }
  function content(item: AuthorizedCanvasItem, center = false) {
    return library ? <SourceContent library={library} item={library.byId.get(item.entityId)!} masked={masked}
      open={peeks.open} filter={filter} /> : <><HybridContent {...controls} item={item} center={center} />{miniApp(item)}</>;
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
        value={library?.refreshing && libraryFilter === query ? '' : query}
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
      {library && <LibraryTools library={library} masked={masked} filter={filter} open={openAfterSync} />}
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
            return <section key={item.entityId} data-entity={item.entityId} data-slot="center" data-paste-target="center"
              className="canvas-tile center" style={position(p)}
              onFocus={e => {
                lastControl.current = { id: item.entityId, element: e.target };
                hooks.onSelectEntity?.(item.entityId);
              }}>
              <header>
                <small>#{item.traits[0]}</small>
                {library ? <>
                  {sticker(item)}
                  <button aria-pressed={pins.includes(item.entityId)} onClick={() => pin(ids => ids.includes(item.entityId)
                    ? ids.filter(id => id !== item.entityId) : [...ids, item.entityId])}>Pin</button>
                </> : hooks.renderFocusControls?.(item) ?? <CandyControls item={item} masked={masked} />}
                {centers.length > 1 && <button aria-label={'Close ' + item.title}
                  onClick={() => dispatch({ type: 'close', id: item.entityId })}>×</button>}
              </header>
              <h2>{item.title}</h2>
              {content(item, true)}
            </section>;
          })}
        </div>
        {library && mode === 'focus' && !items.length && <p role="status">{library.refreshing ? 'Refreshing…'
          : narrow ? 'Private library hidden' : 'Import a source to get started.'}</p>}
        {mode !== 'focus' && !results.value.count && <p role="status">No matches</p>}
        {visible.map(p => {
          const item = byId.get(p.entityId)!;
          const group = p.groupKey && first.get(p.entityId);
          return <div key={item.entityId} className={'canvas-tile ' + p.lod} style={position(p)}
            data-paste-target="collapsed" data-slot={p.slot} data-lod={p.lod} data-entity={item.entityId}>
            {group && <h2>{mode === 'compact-list' ? dateLabels.get(group.key) : '#' + group.key} · {group.entityIds.length}</h2>}
            <button data-active={active === p} data-copy-entity={library ? undefined : p.entityId} title={p.lod === 'candy' ? item.title : undefined}
              onClick={() => promote(p.entityId)}
              onContextMenu={e => { e.preventDefault(); peeks.open(item.entityId); }}>
              {p.lod === 'candy' ? hooks.renderCandy?.(item) ?? <>
                {sticker(item)}
                <span className="candy-title">{item.title}</span>
              </> : <>
                <small>#{item.traits[0]}</small>
                <strong>{item.title}</strong>
                {p.lod === 'card' && <span>{item.body.slice(0, 130)}</span>}
              </>}
            </button>
            {!library && <Attachments {...controls} id={item.entityId} collapsed />}
            {p.lod !== 'candy' && (hooks.renderCardFooter?.(item) ?? (p.lod === 'card' &&
              <div className="card-sticker">{sticker(item)}</div>))}
          </div>;
        })}
      </div>
    </div>
    {journal && retiring && !masked && <DeletionImpactDialog key={retiring} id={retiring} store={store} commit={journal.retire}
      open={peeks.open} close={() => retire(undefined)} renderDeletionFooter={hooks.renderDeletionFooter}
      retired={() => {
        retire(undefined);
        clipboard.reset();
        previous.current = null;
        peeks.move({ allowed: id => !!store.visible(id) });
        dispatch({ type: 'privacy', allowed: store.project(focusIds).map(item => item.entityId) });
      }} />}
    <PeekStack peeks={peeks} items={peeks.path.flatMap(id => (library ? byId.get(id) : store.visible(id)) ?? [])}
      hooks={hooks} promote={promote}>
      {item => content(item)}
    </PeekStack>
    <footer>
      {clipboard.error && <span role="alert">{clipboard.error}</span>}
      <span>{library ? (library.online ? 'Private library · Online' : library.refreshing ? 'Checking access…' : 'Offline · Last authorized sync') : 'Local demo · Saved in this browser'} {masked && '· Protected view'}</span>
      {storageError && <span role="alert">Privacy change applies here only. Could not save the tab setting.</span>}
      <span data-testid="canvas-timing" data-rank-ms={ranking.ms} data-search-ms={results.ms}
        data-layout-ms={layout.ms} data-preview-ms={preview.ms}>
        Rank {ranking.ms.toFixed(2)} · Search {results.ms.toFixed(2)} · Layout {layout.ms.toFixed(2)} · Preview {preview.ms.toFixed(2)} ms
      </span>
    </footer>
  </>;
}
