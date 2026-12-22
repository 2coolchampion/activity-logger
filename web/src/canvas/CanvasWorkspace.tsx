import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Entity } from '@activity-logger/core';
import { centerOriginLayoutEngine, searchCanvas, type LayoutPlacement, type LayoutResult } from '@activity-logger/core/layout';
import type { Action, CanvasState } from './navigation';
import { CardClose } from './CardClose';
import { selectionScroll, stageViewport } from './viewport';
import { alongsidePicker, AlongsideButton } from './Alongside';
import { ActivePanelIndicator } from './ActivePanelIndicator';
import { previewHover, replacementTarget } from './PaneReplacementCue';
import './canvas.css';

function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}
function CenterPane({ placement, isActive, paneCount, replacing, activate, children }: {
  placement: LayoutPlacement; isActive: boolean; paneCount: number;
  replacing: boolean; activate: () => void; children: ReactNode;
}) {
  return <section data-entity={placement.entityId} data-slot="center" data-active={isActive}
    className="canvas-tile center squircle-lg" style={position(placement)}
    onPointerDownCapture={activate} onFocusCapture={activate}>
    {children}
    <ActivePanelIndicator isActive={isActive} paneCount={paneCount} replacing={replacing} />
  </section>;
}

export default function CanvasWorkspace({ items, state, dispatch, selected, peek, children }: {
  items: readonly Entity[];
  state: CanvasState;
  dispatch: (action: Action) => void;
  selected?: string;
  peek: (id: string, origin: HTMLElement) => void;
  children: (item: Entity) => ReactNode;
}) {
  const { mode, query, focusIds, activeId } = state;
  const byId = useMemo(() => new Map(items.map(item => [item.entityId, item])), [items]);
  const alongside = alongsidePicker(focusIds, byId).accepts;
  const [viewport, resize] = useState({ width: 0, height: 0, top: 0, bottom: 0, chPx: 9 });
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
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
  const clusters = useMemo(() => query ? searchCanvas(items, query).clusters : [], [items, query]);
  const layout = useMemo(() => centerOriginLayoutEngine({
    viewport, focusIds, mode, candidates: items, previousLayout: previous.current, searchClusters: clusters,
  }), [viewport, focusIds, mode, items, clusters]);
  useLayoutEffect(() => {
    if (mode === 'focus') previous.current = layout;
  }, [mode, layout]);
  const { placements } = layout;
  const active = mode === 'focus' ? undefined : placements.find(p => p.entityId === selected);
  useLayoutEffect(() => { stage.current?.scrollTo(0, 0); }, [mode, query]);
  useLayoutEffect(() => {
    if (!active) return;
    const el = stage.current!;
    el.scrollTop = selectionScroll(active, el.scrollTop, viewport.height);
  }, [active, viewport.height]);
  // Mount at the measured position so the close target never slides in from (0, 0).
  const centers = viewport.width === 0 ? [] : (mode === 'focus' ? placements : previous.current?.placements ?? [])
    .filter(p => p.slot === 'center' && byId.has(p.entityId));
  const first = new Map(clusters.map(g => [g.entityIds[0], g]));
  const visible = placements.filter(p => p.slot !== 'center' && byId.has(p.entityId) &&
    p.y + p.height >= scroll.y - viewport.top && p.y - 36 <= scroll.y + viewport.height + viewport.bottom &&
    p.x + p.width >= scroll.x && p.x <= scroll.x + viewport.width);
  const extent = placements.reduce((end, p) => Math.max(end, p.y + p.height + 16), 0);

  const [hoveredPreviewId, hoverPreview] = useState<string>();
  const hover = useMemo(() => previewHover(hoverPreview), []);
  useLayoutEffect(() => {
    hover.clear();
    return hover.cancel;
  }, [hover, activeId, focusIds, mode]);
  const target = replacementTarget(state, selected ?? hoveredPreviewId);

  return <div className="canvas-stage" onPointerDownCapture={hover.clear} ref={stage} data-mode={mode}
    onScroll={e => setScroll({ x: e.currentTarget.scrollLeft, y: e.currentTarget.scrollTop })}>
    <span className="canvas-ruler" ref={ruler} />
    <div className="canvas-plane" style={{ height: extent }}>
      <div hidden={mode !== 'focus'}>
        {centers.map(p => {
          const item = byId.get(p.entityId)!;
          const activate = () => dispatch({ type: 'activate', id: p.entityId });
          const close = () => dispatch({ type: 'close', id: p.entityId });
          return <CenterPane key={p.entityId} placement={p} activate={activate} isActive={activeId === p.entityId}
            paneCount={centers.length} replacing={target === p.entityId}>
            <CardClose title={item.title} close={close} />
            <div className="card-scroll">
              {children(item)}
              <div className="card-meta">
                {item.traits[0] && <span>#{item.traits[0].name}</span>}
                {item.updatedAtMs != null && <time>{new Date(item.updatedAtMs).toLocaleDateString()}</time>}
                <button className="touch-close" onClick={close}>Close card</button>
              </div>
            </div>
          </CenterPane>;
        })}
      </div>
      {visible.map(p => {
        const item = byId.get(p.entityId)!;
        const group = p.groupKey && first.get(p.entityId);
        return <div key={item.entityId} className={'canvas-tile ' + p.lod} style={position(p)}
          data-edge={p.x < viewport.width / 2 ? 'left' : 'right'}
          onPointerEnter={event => {
            if (event.pointerType !== 'touch' && p.slot === 'periphery' && replacementTarget(state, item.entityId)) hover.enter(item.entityId);
          }}
          onPointerLeave={() => hover.leave(item.entityId)}
          data-slot={p.slot} data-lod={p.lod} data-entity={item.entityId}>
          {group && <h2>#{group.key} · {group.entityIds.length}</h2>}
          <button className="tile-open" data-active={active === p}
            onClick={() => dispatch({ type: 'promote', id: p.entityId })}
            onContextMenu={e => { e.preventDefault(); peek(item.entityId, e.currentTarget); }}>
            {item.traits[0] && <small>#{item.traits[0].name}</small>}
            <strong>{item.title}</strong>
            {p.lod === 'card' && item.body !== item.title && <span>{item.body.slice(0, 130)}</span>}
          </button>
          {p.slot === 'periphery' && alongside(item.entityId) &&
            <AlongsideButton open={() => dispatch({ type: 'alongside', id: item.entityId })} />}
        </div>;
      })}
    </div>
  </div>;
}
