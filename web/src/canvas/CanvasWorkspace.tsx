import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { GraphEntity, GraphEntityDetail } from '@activity-logger/core';
import { centerOriginLayoutEngine, type LayoutPlacement } from '@activity-logger/core/layout';
import { candidates } from '../entities';
import type { Action, CanvasState } from './navigation';
import { CardClose } from './CardClose';
import { canOpenAlongside, AlongsideButton } from './Alongside';
import { ActivePanelIndicator } from './ActivePanelIndicator';
import { previewHover, replacementTarget } from './PaneReplacementCue';
import './canvas.css';

function position(p: LayoutPlacement): CSSProperties {
  return { transform: `translate3d(${p.x}px, ${p.y}px, 0)`, width: p.width, height: p.height, zIndex: p.z };
}

export default function CanvasWorkspace({ items, details, state, dispatch, peek, selected, children }: {
  items: GraphEntity[];
  details: Map<string, GraphEntityDetail>;
  state: CanvasState;
  dispatch: (action: Action) => void;
  peek: (id: string, origin: HTMLElement) => void;
  selected?: string;
  children: (item: GraphEntityDetail) => ReactNode;
}) {
  const { focusIds, activeId } = state;
  const active = details.get(activeId!);
  const byId = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);
  const [viewport, resize] = useState({ width: 0, height: 0, chPx: 9 });
  const stage = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = stage.current!;
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(el);
      const height = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      resize({ width: el.clientWidth, height: Math.max(0, height), chPx: ruler.current!.offsetWidth / 10 });
    });
    observer.observe(el);
    observer.observe(ruler.current!);
    return () => observer.disconnect();
  }, []);
  const placements = useMemo(() => viewport.width ? centerOriginLayoutEngine({
    viewport, focusIds, mode: 'focus', candidates: candidates(items, active),
  }).placements : [], [viewport, focusIds, active, items]);
  const [hovered, setHovered] = useState<string>();
  const hover = useMemo(() => previewHover(setHovered), []);
  useLayoutEffect(() => {
    hover.clear();
    return hover.cancel;
  }, [hover, state]);
  const target = replacementTarget(state, selected ?? hovered);

  return <div className="canvas-stage" onPointerDownCapture={hover.clear} ref={stage}>
    <span className="canvas-ruler" ref={ruler} />
    <div className="canvas-plane">
      {placements.map(p => {
        const id = p.entityId;
        if (p.slot === 'center') {
          const item = details.get(id);
          if (!item) return null;
          const activate = () => dispatch({ type: 'activate', id });
          const close = () => dispatch({ type: 'close', id });
          return <section key={id} data-entity={id} data-slot="center" data-active={activeId === id}
            className="canvas-tile center squircle-lg" style={position(p)}
            onPointerDownCapture={activate} onFocusCapture={activate}>
            <CardClose title={item.title} close={close} />
            <div className="card-scroll">
              {children(item)}
              <button className="touch-close" onClick={close}>Close card</button>
            </div>
            <ActivePanelIndicator isActive={activeId === id} paneCount={focusIds.length} replacing={target === id} />
          </section>;
        }
        const item = byId.get(id)!;
        const trait = Object.keys(item.traits)[0];
        return <div key={id} className={'canvas-tile ' + p.lod} style={position(p)}
          data-edge={p.x < viewport.width / 2 ? 'left' : 'right'}
          onPointerEnter={event => {
            if (event.pointerType !== 'touch' && replacementTarget(state, id)) hover.enter(id);
          }}
          onPointerLeave={() => hover.leave(id)}
          data-slot={p.slot} data-entity={id}>
          <button className="tile-open" onClick={() => dispatch({ type: 'promote', id })}
            onContextMenu={e => { e.preventDefault(); peek(id, e.currentTarget); }}>
            {trait && <small>{trait}</small>}
            <strong>{item.title}</strong>
            {p.lod === 'card' && <span>{item.plain_text.slice(0, 130)}</span>}
          </button>
          {canOpenAlongside(focusIds, id) &&
            <AlongsideButton open={() => dispatch({ type: 'alongside', id })} />}
        </div>;
      })}
    </div>
  </div>;
}
