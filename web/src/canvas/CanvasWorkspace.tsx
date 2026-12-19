import { Icon } from '../Icon';
import { flushSync } from 'react-dom';
import { rehearsal, type Rehearsal } from '../workspace/runtime';
import { directory } from '../learn/seeds';
import type { Learning } from '../learn/FeatureList';
import { Inspector } from '../learn/Inspector';
import type { LessonOutcome } from '../learn/engine';
import { DemoHost, DemoBoundary } from '../learn/DemoHost';
import { useOnboarding, Banner } from '../learn/Onboarding';
import '../learn/learn.css';
import { componentRef } from '../learn/registry';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore,
  type CSSProperties, type ReactNode } from 'react';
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
import { SourceSticker, MemoryIconSettings } from '../library/Candy';
import { GraphPeek } from '../goals/GraphPeek';
import { useWorkflow } from '../goals/useWorkflow';
import { verifierFor, type DocumentKind } from '../goals/writes';
import type { Summary } from '../goals/goalNavigation';
import { QuickCreate } from '../library/QuickCreate';
import { facets, facetToken } from '../library/projection';
import { mergeSearch } from '../library/search';
import { useMatches, useOfflineMatches } from '../library/useMatches';
import { useActions, isPalettePage, splitAction, suspendCanvasMatches, keyCommands, debugSnapshot, type Action, type Overlay } from '../commands/actions';
import { CommandPalette, Modal } from '../commands/CommandPalette';
import { StatusPill } from '../commands/StatusPill';
import { getTheme, setTheme, subscribeTheme, themes } from '../theme';
import { contextFor, editing } from '../keys/context';
import { useKeymap } from '../keys/useKeymap';
import { WhichKey } from '../keys/WhichKey';
import { KeyDebugger } from '../keys/KeyDebugger';
import { EnableWorkspace } from '../keys/KeymapEditor';
import { activeMap, lessonVersion } from '../workspace/documents';
import { formatShortcut } from '../keys/shortcut';
import { selectionScroll, stageViewport } from './viewport';
import { alongsidePicker, AlongsideButton } from './Alongside';
import { ActivePanelIndicator } from './ActivePanelIndicator';
import { PaneReplacementCue, replacementTarget } from './PaneReplacementCue';
import './canvas.css';

const WorkflowCanvas = lazy(() => import('../goals/WorkflowCanvas'));
function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}
function CenterPane({ placement, isActive, paneCount, slotIndex, replacing, activate, children }: {
  placement: LayoutPlacement; isActive: boolean; paneCount: number; slotIndex: number;
  replacing: boolean; activate: () => void; children: ReactNode;
}) {
  const cardRef = useRef<HTMLElement>(null);
  return <section ref={element => {
    cardRef.current = element;
    return componentRef('canvas.card', isActive ? 'active' : 'focused')(element);
  }} data-entity={placement.entityId} data-slot="center" data-active={isActive}
    className="canvas-tile center squircle-lg" style={position(placement)}
    onPointerDownCapture={activate} onFocusCapture={activate}>
    {children}
    <PaneReplacementCue visible={replacing} />
    <ActivePanelIndicator isActive={isActive} paneCount={paneCount} slotIndex={slotIndex} cardRef={cardRef} />
  </section>;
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
  const [opening, openAfterSync] = useState<{
    id: string; kind: Summary['kind']; goalId?: string; partition?: string;
  }>();
  const [overlay, show] = useState<Overlay>(null);
  const [inspect, inspecting] = useState(false);
  const [bubbles, bubble] = useState(false);
  const [demo, play] = useState<{ runtime: Rehearsal; mode: 'active' | 'passive'; partition?: string; version?: string }>();
  const partition = library.workspace?.partition;
  const onboarding = useOnboarding(partition);
  const completedWatch = useRef<typeof onboarding.live>(undefined);
  const permitted = !masked && !library.refreshing;
  const training = permitted && demo && demo.partition === partition &&
    demo.version === lessonVersion(library.workspace, demo.runtime.lesson.slug) ? demo : undefined;
  useLayoutEffect(() => {
    if (training) return library.beginPractice(training.runtime.lesson.slug, () => flushSync(() => {
      play(undefined);
      if (overlay === 'Feature List / Changelog') show(null);
    }));
  }, [training, library.beginPractice]);
  // Live onboarding persists progress. Acknowledge a watch only after the
  // sandbox has unmounted and the original walkthrough is still authorized.
  useLayoutEffect(() => {
    if (training) return;
    const live = completedWatch.current;
    completedWatch.current = undefined;
    if (live && live === onboarding.live && library.canRestore(partition))
      live.confirm('lesson.watch', 'demo.finished');
  }, [training, onboarding.live, library, partition]);
  const catalog = useMemo(() => directory(masked ? undefined : library.workspace), [library.workspace, masked]);
  useLayoutEffect(() => {
    if (!permitted || demo && !training) {
      play(undefined);
      inspecting(false);
      bubble(false);
      if (isPalettePage(overlay)) show(null);
    }
    if (masked || (!library.refreshing && library.online && !partition)) onboarding.stop();
  }, [permitted, partition, masked, library.online, demo, training]);
  const [actionQuery, setActionQuery] = useState('');
  const [actionId, selectAction] = useState<string>();
  const [hoveredPreviewId, hoverPreview] = useState<string>();
  const [secondQuery, searchSecond] = useState('');
  const [secondId, selectSecond] = useState<string>();
  const second = overlay === 'Second note';
  const [returnSearch, setReturnSearch] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [copyStatus, report] = useState('');
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  const peeks = usePeeks();
  const flow = useWorkflow(library, masked, peeks);
  const view = flow.frame && !masked ? 'workflow' : 'spatial';
  const graphOpen = view === 'workflow';
  const searchQuery = graphOpen ? flow.goal ? flow.query : '' : query;
  const chosen = graphOpen ? flow.selected : selected;
  const selectResult = graphOpen ? flow.select : select;
  const [creating, createKind] = useState<DocumentKind>();
  const origin = useRef<HTMLElement | null>(null);
  const lastView = useRef(view);
  useLayoutEffect(() => {
    function remember(e: FocusEvent) {
      if (!graphOpen && e.target instanceof HTMLElement && e.target.closest('.canvas-stage,.palette-entry'))
        origin.current = e.target;
    }
    document.addEventListener('focusin', remember);
    return () => document.removeEventListener('focusin', remember);
  }, [graphOpen]);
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

  const [viewport, resize] = useState({ width: 0, height: 0, top: 0, bottom: 0, chPx: 9 });
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const beforeSearch = useRef<{ query: string; facet: string; selected?: string; x: number; y: number }>(undefined);
  const restoreScroll = useRef<{ x: number; y: number }>(undefined);
  const stage = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!graphOpen && lastView.current === 'workflow') {
      const target = origin.current;
      (target?.isConnected && !target.closest('[hidden],[inert]') ? target : trigger.current)?.focus({ preventScroll: true });
      origin.current = null;
    }
    lastView.current = view;
  }, [view]);
  useLayoutEffect(() => {
    if (masked || graphOpen || !overlay) beforeSearch.current = undefined;
    else if (overlay === 'Search' && !beforeSearch.current)
      beforeSearch.current = { query, facet, selected, ...scroll };
  }, [overlay, masked, graphOpen]);
  function openGoal(id: string) {
    const prior = beforeSearch.current;
    if (!graphOpen && prior) {
      dispatch({ type: 'query', value: prior.query });
      select(prior.selected);
      setFacet(prior.facet);
      restoreScroll.current = prior;
    }
    flow.enter(id);
  }
  function beginPicker(from?: string) {
    if (!flow.writable) return;
    flow.reset();
    flow.pick({ from });
    show('Search');
  }
  function create(kind?: DocumentKind) {
    createKind(kind);
    show('Quick Create');
  }
  const offsets = useRef(new Map<string, number>());
  const previous = useRef<LayoutResult | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      const el = stage.current!;
      resize({ ...stageViewport(el.clientWidth, el.clientHeight, getComputedStyle(el)), chPx: ruler.current!.offsetWidth / 10 });
    });
    observer.observe(stage.current!);
    observer.observe(ruler.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    generation.current++;
    setPendingHistory(undefined);
    setHistory(masked ? [] : library.history);
  }, [library.history, masked]);

  function switchMode(next: 'Search' | 'Actions') {
    flow.pick(undefined);
    if (next === 'Actions') setReturnSearch(overlay === 'Search');
    show(next);
  }
  useLayoutEffect(() => {
    hoverPreview(undefined);
    if (!second) {
      searchSecond('');
      selectSecond(undefined);
    }
    if (!isPalettePage(overlay) && overlay !== 'Actions' && overlay !== 'Search') {
      setActionQuery('');
      selectAction(undefined);
      setReturnSearch(false);
    }
  }, [overlay]);
  function back() {
    if (isPalettePage(overlay)) show('Actions');
    else closeOverlay();
  }
  function closeOverlay() {
    if (overlay === 'Status') document.querySelector<HTMLElement>('.status-pill')?.focus();
    show(null);
    setFiles([]);
    flow.pick(undefined);
  }
  function closeCard(id: string) {
    dispatch({ type: 'close', id });
    trigger.current?.focus({ preventScroll: true });
  }
  function promote(id: string, alongside = false) {
    if (library.refreshing || !byId.has(id)) return;
    if (graphOpen) flow.spatial();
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
  function applyPrivacy(next: CanvasPrivacy) {
    generation.current++;
    previous.current = null;
    offsets.current.clear();
    document.getSelection()?.removeAllRanges();
    peeks.move('promote');
    closeOverlay();
    openAfterSync(undefined);
    flow.spatial();
    setPendingHistory(undefined);
    setFacet('');
    select(undefined);
    setPrivacy(next);
    dispatch({ type: 'privacy', allowed: next.narrow ? [] : library.cards.map(item => item.entityId) });
  }
  // A protection enabled by another view of this tab also ends a rehearsal.
  useLayoutEffect(() => {
    if (!training) return;
    function check() {
      const next = readPrivacy();
      if (next.streamer || next.narrow) {
        applyPrivacy(next);
        library.privacyChanged(true);
      }
    }
    check();
    window.addEventListener('storage', check);
    window.addEventListener('focus', check);
    return () => {
      window.removeEventListener('storage', check);
      window.removeEventListener('focus', check);
    };
  }, [training, library]);
  function changePrivacy(key: keyof CanvasPrivacy) {
    const saved = togglePrivacy(privacy, key, applyPrivacy);
    library.privacyChanged(key === 'streamer' ? !streamer || narrow : !narrow || streamer);
    setStorageError(!saved);
  }
  function filter(value: string, fromFacet = true) {
    if (graphOpen) {
      flow.search(value);
      flow.select(undefined);
      if (fromFacet) { peeks.move('promote'); show('Search'); }
      return;
    }
    setFacet(fromFacet ? value : '');
    if (fromFacet) { peeks.move('promote'); show('Search'); }
    select(undefined);
    dispatch({ type: 'query', value });
  }
  useLayoutEffect(() => {
    if (library.refreshing) return;
    if (!library.workspace && (overlay === 'Keyboard Shortcuts' || overlay === 'Enable synced workspace')) closeOverlay();
    if (!graphOpen && facet && facet === query && !items.some(item => item.traits.includes(facet.slice(1)))) filter('', false);
    peeks.move({ allowed: id => !narrow && flow.rows.has(id) });
    if (selected && !flow.rows.has(selected)) select(undefined);
    if (flow.selected && !flow.rows.has(flow.selected)) flow.select(undefined);
    if (focusIds.some(id => !byId.has(id))) {
      dispatch({ type: 'restrict', allowed: [...byId.keys()] });
      if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
    }
    // A sync hint can publish an intermediate, still untyped entity between
    // entity_create and trait_put. Wait for the authorized receipt's kind.
    if (opening && !flow.busy) {
      const { id, kind, goalId, partition } = opening;
      if (masked || partition !== library.workspace?.partition || (goalId && flow.frame?.goalId !== goalId))
        openAfterSync(undefined);
      else if (flow.rows.get(id)?.kind === kind) {
        if (goalId) flow.attach(id);
        else if (kind === 'goal') flow.enter(id);
        else if (kind === 'source') promote(id);
        else peeks.open(id);
        openAfterSync(undefined);
      }
    }
    if (flow.picker && (!flow.goal || !library.online ||
        (flow.picker.from && !flow.memberIds.has(flow.picker.from)))) closeOverlay();
    if (overlay === 'Memory Icon settings' && !library.actions.includes('candy_status')) closeOverlay();
  }, [library, opening, narrow, flow.frame?.goalId, flow.busy]);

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

  const paused = suspendCanvasMatches(overlay, query, !!training);
  const matches = useMatches(library, masked || graphOpen, query, activeId ?? undefined, paused);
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
  const searchRows = useMemo(() => {
    const term = searchQuery.trim().toLowerCase();
    const goals: Summary[] = [], other: Summary[] = [];
    for (const row of flow.rows.values()) {
      if (masked || row.kind === 'source') continue;
      const text = '#' + row.kind + ' ' + row.title.toLowerCase();
      if (term.split(/\s+/).every(token => text.includes(token)))
        (row.kind === 'goal' ? goals : other).push(row);
    }
    const sources = graphOpen ? mergeSearch(items, searchQuery, []).hits : results.rows;
    for (const card of sources) {
      const row = flow.rows.get(card.entityId);
      if (row?.kind === 'source') other.push(row);
    }
    const picker = flow.picker;
    return [...goals, ...other].filter(({ entityId: id }) => !picker || (picker.from
      ? id !== picker.from && flow.memberIds.has(id)
      : id !== flow.frame?.goalId && !flow.memberIds.has(id)));
  }, [searchQuery, masked, graphOpen, flow.rows, flow.picker, flow.memberIds, flow.frame?.goalId, items, results]);
  // Keep the actual pair visible behind the picker while its query changes.
  const previewSearch = overlay === 'Search' && !graphOpen && !masked && focusIds.length === 2;
  const layoutMode = previewSearch ? 'focus' : mode;
  const { layout, layoutMs } = useMemo(() => {
    const start = performance.now();
    const layout = centerOriginLayoutEngine({
      viewport, focusIds, mode: layoutMode, rankedCandidates: ranking, previousLayout: previous.current,
      searchClusters: results.clusters,
    });
    return { layout, layoutMs: performance.now() - start };
  }, [viewport, focusIds, layoutMode, ranking, results]);
  useLayoutEffect(() => {
    if (mode === 'focus' && !library.refreshing) previous.current = layout;
  }, [mode, layout, library.refreshing]);
  const { placements } = layout;
  const active = layoutMode === 'focus' ? undefined : placements.find(p => p.entityId === selected);
  useLayoutEffect(() => { stage.current?.scrollTo(0, 0); }, [mode, query]);
  useLayoutEffect(() => {
    if (graphOpen || !active) return;
    const el = stage.current!;
    el.scrollTop = selectionScroll(active, el.scrollTop, viewport.height);
  }, [active, viewport.height, graphOpen]);
  useLayoutEffect(() => {
    if (!graphOpen && restoreScroll.current) {
      const { x, y } = restoreScroll.current;
      if (!masked) stage.current?.scrollTo(x, y);
      restoreScroll.current = undefined;
    }
  }, [graphOpen]);
  // Mount at the measured position so the close target never slides in from (0, 0).
  const centers = viewport.width === 0 ? [] : (layoutMode === 'focus' ? placements : previous.current?.placements ?? [])
    .filter(p => p.slot === 'center' && byId.has(p.entityId));
  const first = new Map(results.clusters.map(g => [g.entityIds[0], g]));
  const visible = placements.filter(p => p.slot !== 'center' && byId.has(p.entityId) &&
    p.y + p.height >= scroll.y - viewport.top && p.y - 36 <= scroll.y + viewport.height + viewport.bottom &&
    p.x + p.width >= scroll.x && p.x <= scroll.x + viewport.width);
  const extent = placements.reduce((end, p) => Math.max(end, p.y + p.height + 16), 0);

  useCanvasPresence({
    state: graphOpen ? initialState : state, masked, peek: graphOpen ? undefined : peeks.path.at(-1),
    graph: graphOpen ? new Map() : byId, workflow: graphOpen,
    enabled: !training && library.actions.includes('read_skill'),
    visible: [...(layoutMode === 'focus' ? centers : []), ...visible].map(p => p.entityId),
    focus(ids) {
      if (graphOpen || training || inspect) return;
      document.getSelection()?.removeAllRanges();
      peeks.move('promote');
      select(undefined);
      setFacet('');
      dispatch({ type: 'remote', ids });
    },
  });

  const split = alongsidePicker(focusIds, flow.rows, permitted && !graphOpen);
  const alongside = split.accepts;
  useLayoutEffect(() => {
    if (second && !split.available) back();
  }, [second, split.available]);
  const paletteRows = second ? split.results(items, secondQuery) : searchRows;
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
  const keysFor = (action: string) => action === 'layer.dismiss' ? ['Esc'] : config.bindings.filter(row => row.action === action)
    .map(row => formatShortcut(row.keys.join(' ')));
  add('create.open', 'Quick Create', 'Canvas', () => create(),
    { defaultKeys: keysFor('create.open'), aliases: ['import', 'new note'], when: () => !masked });
  const canCreateGoal = online && !masked && library.actions.includes('entity_create') && !!verifierFor(library.workspace, '#goal');
  add('goal.create', 'Create Goal', 'Workflow', () => create('#goal'), { when: () => canCreateGoal });
  add('goal.add', 'Add to Workflow', 'Workflow', () => beginPicker(), { when: () => flow.writable });
  add('goal.back', 'Back', 'Workflow', () => { closeOverlay(); flow.leave(); }, { when: () => graphOpen });
  registry.registerAction(splitAction(() => show('Second note'), split.available));
  add('details', 'Details', 'Canvas', details, { when: () => !graphOpen && mode === 'focus' && !!activeId && byId.has(activeId) });
  add('streamer', 'Streamer Mode', 'Privacy', () => changePrivacy('streamer'), { checked: streamer });
  add('narrow', 'Narrow access', 'Privacy', () => changePrivacy('narrow'), { checked: narrow });
  add('offline', 'Offline related matches', 'Search', () => library.setOfflineSearch(!library.offline), {
    checked: !!library.offline, when: () => !masked && (!!library.offline || !!(online && library.searchPartition)),
    hint: library.offline ? library.offline.index ? 'Offline search ready' : 'Preparing offline search…'
      : 'Save a local index for this session. Privacy modes clear it.',
  });
  for (const value of themes) add('theme.' + value, value[0].toUpperCase() + value.slice(1), 'Theme',
    () => {
      setTheme(value);
      onboarding.live?.confirm('theme.choose', 'theme.changed');
    }, { checked: theme === value });
  add('refresh', 'Refresh library', 'Session', () => { closeOverlay(); library.refresh(); }, { canRun: () => online });
  add('logout', 'Sign out', 'Session', library.logout);
  add('icon', 'Memory Icon settings', 'Advanced', () => show('Memory Icon settings'), {
    when: () => !masked && online && library.actions.includes('candy_status'),
  });
  const keyboard = { when: () => !masked && !library.refreshing };
  const list = 'Feature List / Changelog';
  function inspectUI() {
    if (overlay === 'Actions') show(returnSearch ? 'Search' : null);
    inspecting(true);
  }
  function showList() {
    show(list);
  }
  add('lessons.open', list, 'Help', showList, { ...keyboard, defaultKeys: keysFor('lessons.open'), aliases: ['features', 'lessons', 'onboarding', 'practice'] });
  add('inspector.open', 'Inspect UI Element / Contextual Help', 'Help', inspectUI, { ...keyboard, defaultKeys: keysFor('inspector.open') });
  add('help.bubbles', 'Contextual Help Bubbles', 'Help', () => {
    bubble(!bubbles);
    show(returnSearch ? 'Search' : null);
  }, { ...keyboard, checked: bubbles });
  function exitDemo(outcome: LessonOutcome) {
    if (!training) return;
    if (outcome === 'complete' && training.runtime.lesson.slug === 'status') completedWatch.current = onboarding.live;
    if (outcome === 'failed' || !library.canRestore(training.partition)) closeOverlay();
    play(undefined);
  }
  const learn: Learning = {
    directory: catalog, keysFor,
    liveReady: !onboarding.live && canCreateGoal && library.actions.includes('import_text') &&
      !!verifierFor(library.workspace, '#condition'),
    launch(row, mode) {
      if (!permitted) return;
      inspecting(false);
      if (row.kind === 'onboarding') {
        if (overlay === list) closeOverlay();
        if (learn.liveReady) onboarding.start(row, flow);
      } else play({ runtime: rehearsal(row, config), mode, partition, version: lessonVersion(library.workspace, row.slug) });
    },
  };
  add('keys.edit', 'Keyboard Shortcuts', 'Keyboard', () => show('Keyboard Shortcuts'),
    { ...keyboard, aliases: ['keymap'], hint: library.draft?.memoryOnly ? 'Memory only' :
      library.draft ? 'Device draft · Compare and publish' : undefined });
  add('keys.debug', 'Context & Key Debugger', 'Keyboard', () => { closeOverlay(); keys.toggleDebug(); },
    keyboard);
  add('keys.help', 'Keybinding Help (which-key)', 'Keyboard', () => {
    const search = returnSearch;
    show(search ? 'Search' : null);
    keys.help({ ...contextFor(search ? 'Search' : null, card, !!peeks.path.length,
      searchRows.length, searchQuery, online, masked, graphOpen), editorFocused: search });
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
    overlay === 'Search' || second ? paletteRows.map(row => row.entityId) : [];
  const highlighted = actionsMode ? actionId : second ? secondId : chosen;
  const highlight = actionsMode ? selectAction : second ? selectSecond : selectResult;
  const index = Math.max(0, ids.indexOf(highlighted ?? ''));
  const current = ids[index];
  // Virtualized previews can unmount before a pointerleave event arrives.
  const nearby = hoveredPreviewId && visible.some(p => p.slot === 'periphery' && p.entityId === hoveredPreviewId);
  useLayoutEffect(() => {
    if (!nearby) hoverPreview(undefined);
  }, [nearby]);
  const preview = previewSearch ? current : !overlay && mode === 'focus' && nearby ? hoveredPreviewId : undefined;
  const target = permitted && !graphOpen && !training && !inspect && preview && flow.rows.get(preview)?.kind === 'source'
    ? replacementTarget(state, preview) : null;
  const card = !graphOpen && mode === 'focus' && !!activeId && byId.has(activeId);
  function choose(id: string, how: 'promote' | 'peek' | 'alongside') {
    const row = flow.rows.get(id);
    if (!row || ((second || how === 'alongside') && !alongside(id))) return;
    closeOverlay();
    if (second) return promote(id, true);
    if (flow.picker?.from) flow.connect(flow.picker.from, id);
    else if (flow.picker) flow.attach(id);
    else if (row.kind === 'goal') openGoal(id);
    else if (how === 'peek' || row.kind !== 'source') peeks.open(id);
    else promote(id, how === 'alongside');
  }
  const layer = escapeLayer(state, !!overlay, peeks.path.length);
  const context = contextFor(overlay, card, !!peeks.path.length, ids.length,
    actionsMode ? actionQuery : second ? secondQuery : searchQuery, online, masked, graphOpen);
  const commands = keyCommands({
    switchMode, card, count: ids.length, alongside: !actionsMode && !!current && alongside(current),
    move: step => highlight(ids[(index + step + ids.length) % ids.length]),
    choose: how => { if (actionsMode) registry.dispatch(current); else choose(current, how); },
    edit: () => show('Keyboard Shortcuts'), debug: () => keys.toggleDebug(),
    help: () => keys.help(context), status: () => show('Status'),
    close: () => closeCard(activeId!), create: () => registry.dispatch('create.open'),
    canCreate: canCreateGoal || online && library.actions.some(name => ['import_text', 'import_chat', 'media_stage'].includes(name)),
    dismissible: graphOpen || (layer === 'center' ? card : !!layer),
    dismiss() {
      if (!overlay && graphOpen) return flow.dismiss();
      switch (layer) {
        case 'overlay': back(); break;
        case 'peek': peeks.move('escape'); break;
        case 'center': if (card) closeCard(activeId!); break;
        case 'query': filter('', false); trigger.current?.focus(); break;
      }
    },
  });
  commands['goal.back'] = { canRun: () => graphOpen, run: () => flow.leave() };
  commands['goal.open'] = { canRun: () => !masked && !!library.workspace, run: () => {
    const id = peeks.path.at(-1) ?? flow.frame?.selectedId;
    if (id && flow.rows.get(id)?.kind === 'goal') flow.enter(id, id);
    else filter('#goal');
  } };
  commands['goal.create'] = { canRun: () => canCreateGoal, run: () => create('#goal') };
  context.inspectorActive = inspect;
  context.demoActive = !!training;
  commands['lessons.open'] = { canRun: () => permitted, run: showList };
  commands['inspector.open'] = { canRun: () => permitted, run: inspectUI };
  const keys = useKeymap(context, flow.dialog ? 'Workflow dialog' : overlay, config, commands, library.workspace?.partition);
  const hints = keys.hints && <WhichKey options={keys.hints} hide={keys.hide} />;

  function sticker(item: AuthorizedCanvasItem) {
    return <SourceSticker library={library} item={library.byId.get(item.entityId)!} masked={masked} />;
  }
  function content(item: AuthorizedCanvasItem, center = false) {
    return <SourceContent center={center} library={library} item={library.byId.get(item.entityId)!} masked={masked}
      open={peeks.open} filter={filter} />;
  }

  return <>
    <div className="palette-entry" data-workflow={graphOpen}>
      <button ref={el => {
        trigger.current = el;
        return componentRef('palette.trigger', searchQuery ? 'filtered' : 'ready')(el);
      }} className="palette-trigger" aria-label="Search or run an action" aria-haspopup="dialog"
        onClick={() => show('Search')}>
        <Icon name="search" />
        <span>{searchQuery || 'Search or run an action'}</span>{keysFor('palette.search').map(key => <kbd key={key}>{key}</kbd>)}
      </button>
    </div>
    {graphOpen && flow.goal && <Suspense fallback={<p role="status">Opening Workflow…</p>}>
      <WorkflowCanvas key={flow.goal.entityId} flow={flow} library={library} picker={beginPicker} peek={peeks.open} />
    </Suspense>}
    <div className="canvas-stage" inert={graphOpen} ref={el => {
      stage.current = el;
      return componentRef('canvas', query ? 'search' : activeId ? 'focused' : 'empty')(el);
    }} data-mode={mode} data-ready={!!history && viewport.width > 0}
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
        <div hidden={layoutMode !== 'focus'}>
          {centers.map((p, slotIndex) => {
            const item = byId.get(p.entityId)!;
            const activate = () => dispatch({ type: 'activate', id: p.entityId });
            const close = () => closeCard(p.entityId);
            return <CenterPane key={p.entityId} placement={p} activate={activate} isActive={activeId === p.entityId}
              paneCount={centers.length} slotIndex={slotIndex} replacing={target === p.entityId}>
              <CardClose title={item.title} close={close} />
              <div className="card-scroll" onClick={event => {
                const target = event.target;
                if (target instanceof HTMLElement && target.matches('.card-scroll, .library-source, .inline-note, .inline-note h2')
                    && document.getSelection()?.isCollapsed)
                  event.currentTarget.querySelector<HTMLButtonElement>('.note-preview')?.click();
              }} onScroll={e => offsets.current.set(p.entityId, e.currentTarget.scrollTop)}>
                {content(item, true)}
                <div className="card-meta">{sticker(item)}<span>#{item.traits[0]}</span>
                  {item.updatedAtMs != null && <time>{new Date(item.updatedAtMs).toLocaleDateString()}</time>}
                  <button className="touch-close" onClick={close}>Close card</button>
                </div>
              </div>
            </CenterPane>;
          })}
        </div>
        {mode === 'focus' && !items.length && <p role="status">{library.refreshing ? 'Refreshing…'
          : streamer ? 'Hidden in Streamer Mode' : narrow ? 'Hidden by Narrow access' : 'Use Quick Create to get started.'}</p>}
        {layoutMode !== 'focus' && !results.rows.length && <p role="status">No matches</p>}
        {visible.map(p => {
          const item = byId.get(p.entityId)!;
          const group = p.groupKey && first.get(p.entityId);
          return <div key={item.entityId} className={'canvas-tile ' + p.lod} style={position(p)}
            data-edge={p.x < viewport.width / 2 ? 'left' : 'right'}
            onPointerEnter={event => { if (event.pointerType !== 'touch' && p.slot === 'periphery') hoverPreview(item.entityId); }}
            onPointerLeave={() => hoverPreview(undefined)}
            data-slot={p.slot} data-lod={p.lod} data-entity={item.entityId}>
            {group && <h2>#{group.key} · {group.entityIds.length}</h2>}
            <button className="tile-open" data-active={active === p} title={p.lod === 'candy' ? item.title : undefined}
              onClick={() => choose(p.entityId, 'promote')}
              onContextMenu={e => { e.preventDefault(); choose(item.entityId, 'peek'); }}>
              {p.lod === 'candy' ? <>
                {sticker(item)}
                <span className="sr-only">{item.title}</span>
              </> : <>
                <small>#{item.traits[0]}</small>
                <strong>{item.title}</strong>
                {p.lod === 'card' && item.body !== item.title && <span>{item.body.slice(0, 130)}</span>}
              </>}
            </button>
            {p.slot === 'periphery' && alongside(item.entityId) &&
              <AlongsideButton open={() => choose(item.entityId, 'alongside')} />}
            {p.lod === 'card' && <div className="card-sticker">{sticker(item)}</div>}
          </div>;
        })}
      </div>
    </div>
    <PeekStack peeks={peeks} alongside={alongside} openAlongside={id => choose(id, 'alongside')} items={peeks.path.flatMap(id => !narrow && flow.rows.has(id) ? [flow.rows.get(id)!] : [])}
      promote={id => flow.rows.get(id)?.kind === 'goal' ? flow.enter(id, id) : promote(id)}>
      {row => row.kind === 'source' ? content(row.card) : <GraphPeek row={row} library={library} />}
    </PeekStack>
    <StatusPill library={library} privacy={privacy} open={overlay === 'Status'}
      toggle={() => show(overlay === 'Status' ? null : 'Status')} />
    {storageError && <span role="alert" className="storage-error">Privacy change applies here only. Could not save the tab setting.</span>}
    {!masked && keys.events && <KeyDebugger context={keys.context} events={keys.events} close={keys.toggleDebug} />}
    {!context.paletteOpen && hints}
    {(overlay === 'Search' || overlay === 'Actions' || (isPalettePage(overlay) && permitted)) &&
      <CommandPalette mode={overlay} switchMode={switchMode} library={library} learn={learn} suspended={!!training}
        draft={actionQuery} setDraft={setActionQuery} hints={hints} keysFor={keysFor}
        help={!masked && overlay === 'Search' ? () => keys.help({ ...context, editorFocused: true }) : undefined}
        picker={second ? 'Open a note side-by-side' : flow.picker && (flow.picker.from ? 'Connect to…' : 'Add to Workflow')}
        create={flow.picker && !flow.picker.from ? () => create() : undefined}
        query={second ? secondQuery : searchQuery} change={second ? searchSecond : value => filter(value, false)}
        previewSearch={previewSearch} results={paletteRows} selected={highlighted} select={highlight}
        registry={registry} alongside={alongside} close={back} dismiss={closeOverlay} choose={choose} />}
    {overlay && !isPalettePage(overlay) && !['Status', 'Search', 'Actions'].includes(overlay) &&
      <Modal name={overlay} close={closeOverlay}>
        {overlay === 'Enable synced workspace' && !masked && library.workspace &&
          <EnableWorkspace library={library} close={closeOverlay} />}
        {overlay === 'Quick Create' && !masked && <QuickCreate library={library} files={files}
          initialKind={creating} member={!!flow.picker} done={(id, kind) => {
            onboarding.live?.created(id, kind);
            closeOverlay();
            openAfterSync({ id, kind: kind === '#goal' ? 'goal' : kind ? 'condition' : 'source',
              goalId: flow.picker ? flow.frame?.goalId : undefined, partition: library.workspace?.partition });
          }} />}
        {overlay === 'Memory Icon settings' && !masked && online && library.actions.includes('candy_status') &&
          <MemoryIconSettings library={library} />}
        {overlay === 'Diagnostics' && <>
          <p>{mode} · {focusIds.length} open · {items.length} candidates · {Math.round(layoutMs)} ms</p>
          <button onClick={() => registry.dispatch('copy')}>Copy debug snapshot</button>
          <p role="status">{copyStatus}</p>
        </>}
      </Modal>}
    {permitted && !training && (inspect || bubbles) &&
      <Inspector learn={learn} active={inspect} bubbles={bubbles} inspect={() => inspecting(true)}
        close={() => inspecting(false)} opened={id => {
          if (id === 'status.pill') onboarding.live?.confirm('status.inspect', 'status.inspected');
        }} />}
    {training && <DemoBoundary cancel={() => exitDemo('failed')}>
      <DemoHost key={training.runtime.lesson.slug} runtime={training.runtime} mode={training.mode}
        canRestore={() => library.canRestore(training.partition)} exit={exitDemo} />
    </DemoBoundary>}
    {onboarding.live && !masked && !training && <Banner live={onboarding.live} stop={onboarding.stop}
      view={{ flow, canvas: state, peek: peeks.path.at(-1), overlay, help: !!keys.hints, debug: !!keys.events, online }} />}
  </>;
}
