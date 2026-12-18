import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore,
  type CSSProperties } from 'react';
import { centerOriginLayoutEngine, rankCandidates,
  type AuthorizedCanvasItem, type CoOpenAffinity, type LayoutPlacement, type LayoutResult,
} from '@activity-logger/core/layout';
import { useCanvasPresence } from '../presence/useCanvasPresence';
import { readPrivacy, togglePrivacy, type CanvasPrivacy } from './privacy';
import { escapeLayer, initialState, navigate } from './navigation';
import { PeekStack, usePeeks } from './PeekStack';
import { CardClose } from './CardClose';
import type { Library } from '../library/LibraryGate';
import { SourceContent } from '../library/SourceContent';
import { SourceSticker, Playbook } from '../library/Candy';
import { Runner } from '../library/Runner';
import { QuickCreate } from '../library/QuickCreate';
import { facets, facetToken } from '../library/projection';
import { mergeSearch } from '../library/search';
import { useMatches, useOfflineMatches } from '../library/useMatches';
import { useActions, keyCommands, debugSnapshot, type Action, type Overlay } from '../commands/actions';
import { CommandPalette, Modal, modifier } from '../commands/CommandPalette';
import { StatusPill } from '../commands/StatusPill';
import { getTheme, setTheme, subscribeTheme, themes } from '../theme';
import { contextFor, editing } from '../keys/context';
import { useKeymap } from '../keys/useKeymap';
import { WhichKey } from '../keys/WhichKey';
import { KeyDebugger } from '../keys/KeyDebugger';
import { KeymapEditor, EnableWorkspace } from '../keys/KeymapEditor';
import { activeMap } from '../workspace/documents';
import './canvas.css';

function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}
export default function CanvasWorkspace({ library }: { library: Library }) {
  const [privacy, setPrivacy] = useState(() => readPrivacy());
  const { streamer, narrow } = privacy;
  const masked = streamer || narrow;
  const [storageError, setStorageError] = useState(false);
  const items = useMemo(() => narrow ? [] : library.cards, [narrow, library.cards]);
  const byId = useMemo(() => new Map(items.map(item => [item.entityId, item])), [items]);
  const [state, dispatch] = useReducer(navigate, items, cards =>
    navigate(initialState, { type: 'remote', ids: cards.slice(0, 1).map(item => item.entityId) }));
  const { mode, query, focusIds, activeId } = state;
  const [selected, select] = useState<string>();
  const [facet, setFacet] = useState('');
  const [opening, openAfterSync] = useState<string>();
  const [overlay, show] = useState<Overlay>(null);
  const [actionQuery, setActionQuery] = useState('');
  const [actionId, selectAction] = useState<string>();
  const [returnSearch, setReturnSearch] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [copyStatus, report] = useState('');
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  const peeks = usePeeks();
  const [nowMs] = useState(Date.now);
  const [history, setHistory] = useState<CoOpenAffinity[]>();
  const [historyWrites, setHistoryWrites] = useState(0);
  const [pendingHistory, setPendingHistory] = useState<CoOpenAffinity[]>();
  const generation = useRef(0);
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
  const trigger = useRef<HTMLButtonElement>(null);
  const offsets = useRef(new Map<string, number>());
  const previous = useRef<LayoutResult | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      const el = stage.current!;
      resize({ width: el.clientWidth, height: el.clientHeight, chPx: ruler.current!.offsetWidth / 10 });
    });
    observer.observe(stage.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    generation.current++;
    setPendingHistory(undefined);
    setHistory(masked ? [] : library.history);
  }, [library.history, masked]);

  function switchMode(next: 'Search' | 'Actions') {
    if (next === 'Actions') setReturnSearch(overlay === 'Search');
    show(next);
  }
  useLayoutEffect(() => {
    if (overlay !== 'Actions' && overlay !== 'Search') {
      setActionQuery('');
      selectAction(undefined);
      setReturnSearch(false);
    }
  }, [overlay]);
  function closeOverlay() {
    if (overlay === 'Status') document.querySelector<HTMLElement>('.status-pill')?.focus();
    show(null);
    setFiles([]);
  }
  function closeCard(id: string) {
    dispatch({ type: 'close', id });
    trigger.current?.focus({ preventScroll: true });
  }
  function promote(id: string, alongside = false) {
    if (library.refreshing || !byId.has(id)) return;
    const action = { type: alongside ? 'alongside' : 'promote', id } as const;
    const next = navigate(state, action);
    if (next === state) return;
    if (!masked && next.focusIds.length === 2 && !focusIds.includes(id) && next.focusIds.every(key => byId.has(key))) {
      const epoch = generation.current;
      setHistoryWrites(count => count + 1);
      void library.pair(next.focusIds[0], next.focusIds[1])
        .then(pairs => { if (generation.current === epoch) setPendingHistory(pairs); }, () => {})
        .finally(() => setHistoryWrites(count => count - 1));
    }
    select(undefined);
    setFacet('');
    peeks.move('promote');
    dispatch(action);
    requestAnimationFrame(() => {
      if (!document.querySelector('dialog[open]')) trigger.current?.focus({ preventScroll: true });
    });
  }
  function changePrivacy(key: keyof CanvasPrivacy) {
    const saved = togglePrivacy(privacy, key, next => {
      generation.current++;
      previous.current = null;
      offsets.current.clear();
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      closeOverlay();
      openAfterSync(undefined);
      setPendingHistory(undefined);
      setFacet('');
      select(undefined);
      setPrivacy(next);
      dispatch({ type: 'privacy', allowed: next.narrow ? [] : library.cards.map(item => item.entityId) });
    });
    library.privacyChanged(key === 'streamer' ? !streamer || narrow : !narrow || streamer);
    setStorageError(!saved);
  }
  function filter(value: string, fromFacet = true) {
    setFacet(fromFacet ? value : '');
    if (fromFacet) { peeks.move('promote'); show('Search'); }
    select(undefined);
    dispatch({ type: 'query', value });
  }
  useLayoutEffect(() => {
    if (library.refreshing) return;
    if (!library.workspace && (overlay === 'Keyboard Shortcuts' || overlay === 'Enable synced workspace')) closeOverlay();
    if (facet && facet === query && !items.some(item => item.traits.includes(facet.slice(1)))) filter('', false);
    peeks.move({ allowed: id => byId.has(id) });
    if (selected && !byId.has(selected)) select(undefined);
    if (focusIds.some(id => !byId.has(id))) {
      dispatch({ type: 'restrict', allowed: [...byId.keys()] });
      if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
    }
    if (opening && byId.has(opening)) {
      promote(opening);
      openAfterSync(undefined);
    }
    if ((overlay === 'Runner' && !library.actions.includes('playbook_preview')) ||
        (overlay === 'Memory Icon settings' && !library.actions.includes('candy_status'))) closeOverlay();
  }, [library, opening, narrow]);

  useLayoutEffect(() => {
    if (library.refreshing) return;
    for (const id of offsets.current.keys())
      if (!focusIds.includes(id) || !byId.has(id)) offsets.current.delete(id);
    if (mode !== 'focus') return;
    for (const el of stage.current!.querySelectorAll<HTMLElement>('.card-scroll')) {
      const offset = offsets.current.get(el.parentElement!.dataset.entity!);
      if (offset !== undefined) el.scrollTop = offset;
    }
  }, [library.refreshing, focusIds, byId, mode]);

  const matches = useMatches(library, masked, query, activeId ?? undefined);
  const ranking = useMemo(() => {
    const similarity = new Map(matches.map(hit => [hit.entity_id, hit.similarity]));
    return rankCandidates({
      items: items.map(item => ({ ...item, similarity: similarity.get(item.entityId) })),
      focusIds, edges: library.edges, coOpenAffinities: masked ? [] : history ?? [], nowMs,
    });
  }, [items, focusIds, history, nowMs, library.edges, matches, masked]);
  const candidates = useMemo(() => items.filter(item =>
    item.traits[0] !== 'turn' || /(?:^|\s)(#|trait:)turn(?:\s|$)/i.test(query)), [items, query]);
  const offline = useOfflineMatches(library, masked, query, candidates);
  const results = useMemo(() => {
    const { clusters } = mergeSearch(candidates, query, matches.map(hit => hit.entity_id), offline);
    return { clusters, rows: clusters.flatMap(group => group.entityIds.map(id => byId.get(id)!)) };
  }, [candidates, query, matches, offline, byId]);
  const { layout, layoutMs } = useMemo(() => {
    const start = performance.now();
    const layout = centerOriginLayoutEngine({
      viewport, focusIds, mode, rankedCandidates: ranking, previousLayout: previous.current,
      searchClusters: results.clusters,
    });
    return { layout, layoutMs: performance.now() - start };
  }, [viewport, focusIds, mode, ranking, results]);
  useLayoutEffect(() => {
    if (mode === 'focus' && !library.refreshing) previous.current = layout;
  }, [mode, layout, library.refreshing]);
  const { placements } = layout;
  const active = mode === 'focus' ? undefined : placements.find(p => p.entityId === selected);
  useLayoutEffect(() => { stage.current?.scrollTo(0, 0); }, [mode, query]);
  useLayoutEffect(() => {
    if (!active) return;
    const el = stage.current!;
    if (active.y < el.scrollTop || active.y + active.height > el.scrollTop + el.clientHeight)
      el.scrollTop = active.y - 40;
  }, [active]);
  // Mount at the measured position so the close target never slides in from (0, 0).
  const centers = viewport.width === 0 ? [] : (mode === 'focus' ? placements : previous.current?.placements ?? [])
    .filter(p => p.slot === 'center' && byId.has(p.entityId));
  const first = new Map(results.clusters.map(g => [g.entityIds[0], g]));
  const visible = placements.filter(p => p.slot !== 'center' && byId.has(p.entityId) &&
    p.y + p.height >= scroll.y && p.y - 36 <= scroll.y + viewport.height &&
    p.x + p.width >= scroll.x && p.x <= scroll.x + viewport.width);
  const extent = placements.reduce((end, p) => Math.max(end, p.y + p.height + 16), 0);

  useCanvasPresence({
    state, masked, peek: peeks.path.at(-1), graph: byId,
    enabled: library.actions.includes('read_skill'),
    visible: [...(mode === 'focus' ? centers : []), ...visible].map(p => p.entityId),
    focus(ids) {
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      select(undefined);
      setFacet('');
      dispatch({ type: 'remote', ids });
    },
  });

  const alongside = (id: string) => focusIds.length === 1 && !focusIds.includes(id) && byId.has(id);
  const online = library.online && !library.refreshing;
  const registry = useActions();
  function add(id: string, label: string, group: string, run: () => void, options: Partial<Action> = {}) {
    registry.registerAction({ id, label, group, run, defaultKeys: [], when: () => true, canRun: () => true, ...options });
  }
  function details() {
    closeOverlay();
    requestAnimationFrame(() => {
      const panel = stage.current?.querySelector<HTMLDetailsElement>('.center[data-active=true] .source-details');
      if (panel) {
        panel.open = true;
        panel.querySelector('summary')?.focus();
        panel.scrollIntoView({ block: 'nearest' });
      }
    });
  }
  const config = library.draft?.config ?? activeMap(library.workspace).config;
  const keysFor = (action: string) => config.bindings.filter(row => row.action === action)
    .map(row => row.keys.map(key => key.replace(/^Mod\+/, modifier() + '+')).join(' '));
  add('create.open', 'Quick Create', 'Canvas', () => show('Quick Create'),
    { defaultKeys: keysFor('create.open'), aliases: ['import', 'new note'], when: () => !masked });
  add('alongside', 'Open alongside', 'Canvas', () => { closeOverlay(); promote(selected!, true); },
    { defaultKeys: keysFor('result.alongside'), when: () => !!selected && alongside(selected) });
  add('details', 'Details', 'Canvas', details, { when: () => mode === 'focus' && !!activeId && byId.has(activeId) });
  add('streamer', 'Streamer Mode', 'Privacy', () => changePrivacy('streamer'), { checked: streamer });
  add('narrow', 'Narrow access', 'Privacy', () => changePrivacy('narrow'), { checked: narrow });
  add('offline', 'Offline related matches', 'Search', () => library.setOfflineSearch(!library.offline), {
    checked: !!library.offline, when: () => !masked && (!!library.offline || !!(online && library.searchPartition)),
    hint: library.offline ? library.offline.index ? 'Offline search ready' : 'Preparing offline search…'
      : 'Save a local index for this session. Privacy modes clear it.',
  });
  for (const value of themes) add('theme.' + value, value[0].toUpperCase() + value.slice(1), 'Theme',
    () => setTheme(value), { checked: theme === value });
  add('refresh', 'Refresh library', 'Session', () => { closeOverlay(); library.refresh(); }, { canRun: () => online });
  add('logout', 'Sign out', 'Session', library.logout);
  add('icon', 'Memory Icon settings', 'Advanced', () => show('Memory Icon settings'), {
    aliases: ['Candy', 'Playbook'], when: () => !masked && online && library.actions.includes('candy_status'),
  });
  add('runner', 'Runner', 'Advanced', () => show('Runner'),
    { when: () => !masked && online && library.actions.includes('playbook_preview') });
  const keyboard = { when: () => !masked && !library.refreshing };
  add('keys.edit', 'Keyboard Shortcuts', 'Keyboard', () => show('Keyboard Shortcuts'),
    { ...keyboard, aliases: ['keymap'], hint: library.draft?.memoryOnly ? 'Memory only' :
      library.draft ? 'Device draft · Compare and publish' : undefined });
  add('keys.debug', 'Context & Key Debugger', 'Keyboard', () => { closeOverlay(); keys.toggleDebug(); },
    keyboard);
  add('keys.help', 'Keybinding Help (which-key)', 'Keyboard', () => {
    const search = returnSearch;
    show(search ? 'Search' : null);
    keys.help({ ...contextFor(search ? 'Search' : null, card, !!peeks.path.length,
      results.rows.length, query, online, masked), editorFocused: search });
  }, { ...keyboard, defaultKeys: keysFor('keys.help') });
  add('workspace.enable', 'Enable synced workspace', 'Workspace', () => show('Enable synced workspace'),
    { when: () => !masked && online && library.actions.includes('workspace_list') });
  add('diagnostics', 'Diagnostics', 'Advanced', () => { report(''); show('Diagnostics'); });
  add('copy', 'Copy debug snapshot', 'Diagnostics', async () => {
    show('Diagnostics');
    try {
      await navigator.clipboard.writeText(debugSnapshot(state, items.length, masked, online, layoutMs, ranking[0]?.score ?? 0));
      report('Snapshot copied.');
    } catch { report('Clipboard unavailable.'); }
  });
  const visualFacets = useMemo(() => masked ? [] : [...new Set(library.items.flatMap(facets))].sort(), [masked, library.items]);
  if (!masked && overlay === 'Actions') {
    for (const kind of ['text', 'voice', 'image', 'conversation', 'idea', 'turn'])
      add('kind.' + kind, '#' + kind, 'Sources', () => filter('#' + kind));
    for (const value of visualFacets)
      add('facet.' + value, value, 'Visual facets', () => filter('#' + facetToken(value)));
  }

  const actionsMode = overlay === 'Actions';
  const ids = actionsMode ? registry.match(actionQuery).map(row => row.id) :
    overlay === 'Search' ? results.rows.map(row => row.entityId) : [];
  const index = Math.max(0, ids.indexOf((actionsMode ? actionId : selected) ?? ''));
  const current = ids[index];
  const card = mode === 'focus' && !!activeId && byId.has(activeId);
  function choose(id: string, how: 'promote' | 'peek' | 'alongside') {
    if (!byId.has(id)) return;
    closeOverlay();
    if (how === 'peek') peeks.open(id);
    else promote(id, how === 'alongside');
  }
  const layer = escapeLayer(state, !!overlay, peeks.path.length);
  const context = contextFor(overlay, card, !!peeks.path.length, ids.length,
    actionsMode ? actionQuery : query, online, masked);
  const commands = keyCommands({
    switchMode, card, count: ids.length, alongside: !actionsMode && !!current && alongside(current),
    move: step => (actionsMode ? selectAction : select)(ids[(index + step + ids.length) % ids.length]),
    choose: how => { if (actionsMode) registry.dispatch(current); else choose(current, how); },
    edit: () => show('Keyboard Shortcuts'), debug: () => keys.toggleDebug(),
    help: () => keys.help(context), status: () => show('Status'),
    close: () => closeCard(activeId!), create: () => registry.dispatch('create.open'),
    canCreate: online && library.actions.some(name => ['import_text', 'import_chat', 'media_stage'].includes(name)),
    dismissible: layer === 'center' ? card : !!layer,
    dismiss() {
      switch (layer) {
        case 'overlay': closeOverlay(); break;
        case 'peek': peeks.move('escape'); break;
        case 'center': if (card) closeCard(activeId!); break;
        case 'query': filter('', false); trigger.current?.focus(); break;
      }
    },
  });
  const keys = useKeymap(context, overlay, config, commands, library.workspace?.partition);
  const hints = keys.hints && <WhichKey options={keys.hints} hide={keys.hide} />;

  function sticker(item: AuthorizedCanvasItem) {
    return <SourceSticker library={library} item={library.byId.get(item.entityId)!} masked={masked} />;
  }
  function content(item: AuthorizedCanvasItem) {
    return <SourceContent library={library} item={library.byId.get(item.entityId)!} masked={masked}
      open={peeks.open} filter={filter} />;
  }

  return <>
    <div className="palette-entry">
      <button ref={trigger} className="palette-trigger" aria-label="Search or run an action" aria-haspopup="dialog"
        onClick={() => show('Search')}>
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r="6"/><path d="m13 13 5 5"/>
        </svg>
        <span>{query || 'Search or run an action'}</span>{keysFor('palette.search').map(key => <kbd key={key}>{key}</kbd>)}
      </button>
      <span role="tooltip">Actions {keysFor('palette.actions').map(key => <kbd key={key}>{key}</kbd>)}</span>
    </div>
    <div className="canvas-stage" ref={stage} data-mode={mode} data-ready={!!history && viewport.width > 0}
      data-viewport-width={viewport.width} data-viewport-height={viewport.height}
      data-history-pending={!history || historyWrites > 0 || !!pendingHistory}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={e => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        if (!editing(e.target) && !masked) {
          setFiles(Array.from(e.dataTransfer.files));
          registry.dispatch('create.open');
        }
      }}
      onScroll={e => setScroll({ x: e.currentTarget.scrollLeft, y: e.currentTarget.scrollTop })}>
      <span className="canvas-ruler" ref={ruler} />
      <div className="canvas-plane" style={{ height: extent }}>
        <div hidden={mode !== 'focus'}>
          {centers.map(p => {
            const item = byId.get(p.entityId)!;
            const activate = () => dispatch({ type: 'activate', id: p.entityId });
            const close = () => closeCard(p.entityId);
            return <section key={p.entityId} data-entity={p.entityId} data-slot="center" data-active={activeId === p.entityId}
              className="canvas-tile center squircle-lg" style={position(p)} onPointerDownCapture={activate} onFocusCapture={activate}>
              <CardClose title={item.title} close={close} />
              <div className="card-scroll" onScroll={e => offsets.current.set(p.entityId, e.currentTarget.scrollTop)}>
                <h2>{item.title}</h2>
                {content(item)}
                <div className="card-meta">{sticker(item)}<span>#{item.traits[0]}</span>
                  {item.updatedAtMs != null && <time>{new Date(item.updatedAtMs).toLocaleDateString()}</time>}
                  <button className="touch-close" onClick={close}>Close card</button>
                </div>
              </div>
            </section>;
          })}
        </div>
        {mode === 'focus' && !items.length && <p role="status">{library.refreshing ? 'Refreshing…'
          : streamer ? 'Hidden in Streamer Mode' : narrow ? 'Hidden by Narrow access' : 'Use Quick Create to get started.'}</p>}
        {mode !== 'focus' && !results.rows.length && <p role="status">No matches</p>}
        {visible.map(p => {
          const item = byId.get(p.entityId)!;
          const group = p.groupKey && first.get(p.entityId);
          return <div key={item.entityId} className={'canvas-tile ' + p.lod} style={position(p)}
            data-slot={p.slot} data-lod={p.lod} data-entity={item.entityId}>
            {group && <h2>#{group.key} · {group.entityIds.length}</h2>}
            <button data-active={active === p} title={p.lod === 'candy' ? item.title : undefined}
              onClick={() => promote(p.entityId)}
              onContextMenu={e => { e.preventDefault(); peeks.open(item.entityId); }}>
              {p.lod === 'candy' ? <>
                {sticker(item)}
                <span className="sr-only">{item.title}</span>
              </> : <>
                <small>#{item.traits[0]}</small>
                <strong>{item.title}</strong>
                {p.lod === 'card' && item.body !== item.title && <span>{item.body.slice(0, 130)}</span>}
              </>}
            </button>
            {p.lod === 'card' && <div className="card-sticker">{sticker(item)}</div>}
          </div>;
        })}
      </div>
    </div>
    <PeekStack peeks={peeks} items={peeks.path.flatMap(id => byId.get(id) ?? [])} promote={promote}>
      {content}
    </PeekStack>
    <StatusPill library={library} privacy={privacy} open={overlay === 'Status'}
      toggle={() => show(overlay === 'Status' ? null : 'Status')} />
    {storageError && <span role="alert" className="storage-error">Privacy change applies here only. Could not save the tab setting.</span>}
    {!masked && keys.events && <KeyDebugger context={keys.context} events={keys.events} close={keys.toggleDebug} />}
    {!context.paletteOpen && hints}
    {(overlay === 'Search' || overlay === 'Actions') && <CommandPalette mode={overlay} switchMode={switchMode}
      draft={actionQuery} setDraft={setActionQuery} hints={hints} keysFor={keysFor}
      help={!masked && !actionsMode ? () => keys.help({ ...context, editorFocused: true }) : undefined}
      query={query} change={value => filter(value, false)} results={results.rows}
      selected={actionsMode ? actionId : selected} select={actionsMode ? selectAction : select}
      registry={registry} alongside={alongside} close={closeOverlay} choose={choose} />}
    {overlay && !['Status', 'Search', 'Actions'].includes(overlay) &&
      <Modal name={overlay} close={closeOverlay}>
        {overlay === 'Keyboard Shortcuts' && !library.workspace && <p>Refresh the library to edit shortcuts.</p>}
        {overlay === 'Keyboard Shortcuts' && !masked && library.workspace &&
          <KeymapEditor key={library.workspace.partition} library={library} close={closeOverlay} />}
        {overlay === 'Enable synced workspace' && !masked && library.workspace &&
          <EnableWorkspace library={library} close={closeOverlay} />}
        {overlay === 'Quick Create' && !masked && <QuickCreate library={library} files={files}
          done={id => { closeOverlay(); openAfterSync(id); }} />}
        {overlay === 'Runner' && !masked && library.actions.includes('playbook_preview') &&
          <Runner key={library.actions.join()} library={library} />}
        {overlay === 'Memory Icon settings' && !masked && online && library.actions.includes('candy_status') &&
          <Playbook library={library} />}
        {overlay === 'Diagnostics' && <>
          <p>{mode} · {focusIds.length} open · {items.length} candidates · {Math.round(layoutMs)} ms</p>
          <button onClick={() => registry.dispatch('copy')}>Copy debug snapshot</button>
          <p role="status">{copyStatus}</p>
        </>}
      </Modal>}
  </>;
}
