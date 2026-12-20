import { peekGeometry } from './peekGeometry';
import { editing } from '../keys/context';
import { AlongsideButton } from './Alongside';
import { CardClose } from './CardClose';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Summary } from '../goals/goalNavigation';

type Action =
  | { close: number }
  | { open: string; origin?: HTMLElement }
  | { depth: number }
  | { allowed: (id: string) => boolean }
  | 'escape'
  | 'promote';
export function peekPath(path: string[], action: Action) {
  if (action === 'escape') return path.slice(0, -1);
  if (action === 'promote') return [];
  if ('close' in action) return path.filter((_, i) => i !== action.close);
  if ('open' in action) return [...path, action.open];
  if ('depth' in action) return path.slice(0, action.depth);
  const hidden = path.findIndex((id) => !action.allowed(id));
  return hidden < 0 ? path : path.slice(0, hidden);
}

export function usePeeks() {
  const [path, setPath] = useState<string[]>([]);
  const [active, select] = useState(-1);
  const origins = useRef<{ element: HTMLElement; rect?: DOMRect }[]>([]);
  function move(action: Action) {
    if (action === 'escape' && active >= 0) action = { close: active };
    const next = peekPath(path, action);
    if (next === path) return;
    if (typeof action === 'object' && 'close' in action && action.close < path.length - 1) {
      // Preserve independent origins, but don't return focus to a closed parent tab.
      const [removed] = origins.current.splice(action.close, 1);
      const child = origins.current[action.close];
      if (child.element.closest('[data-peek-depth]')) child.element = removed.element;
    } else if (next.length > path.length) {
      const element =
        typeof action === 'object' && 'open' in action && action.origin
          ? action.origin
          : document.activeElement instanceof HTMLElement
            ? document.activeElement
            : document.body;
      origins.current.push({
        element,
        rect: element === document.body ? undefined : element.getBoundingClientRect(),
      });
    } else {
      const origin = origins.current.splice(next.length)[0]?.element;
      if (action !== 'promote') {
        const restricted = typeof action === 'object' && 'allowed' in action;
        const target =
          !restricted && origin?.isConnected && !origin.closest('[hidden]') && origin !== document.body
            ? origin
            : document.querySelector<HTMLElement>('.palette-trigger');
        target?.focus({ preventScroll: true });
      }
    }
    select(next.length - 1);
    setPath(next);
  }
  return {
    path,
    move,
    origins,
    active,
    select,
    open: (open: string, origin?: HTMLElement) => move({ open, origin }),
  };
}

type StackProps = {
  peeks: Pick<ReturnType<typeof usePeeks>, 'path' | 'move' | 'open'> &
    Partial<Pick<ReturnType<typeof usePeeks>, 'origins' | 'active' | 'select'>>;
  items: Summary[];
  promote: (id: string) => void;
  children: (item: Summary) => ReactNode;
  alongside?: (id: string) => boolean;
  openAlongside?: (id: string) => void;
};

export function closeAllShortcut(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.altKey ? event.code === 'KeyW' : event.key === 'Escape')
  );
}

export function PeekStack({ peeks, items, promote, alongside, openAlongside, children }: StackProps) {
  const stack = useRef<HTMLDivElement>(null);
  const depth = items.length;
  const active = Math.min(peeks.active ?? depth - 1, depth - 1);
  useLayoutEffect(() => {
    stack.current?.querySelector<HTMLElement>('.peek:not([hidden])')?.focus({ preventScroll: true });
  }, [depth]);
  useLayoutEffect(() => {
    const host = stack.current;
    if (!host) return;
    const source = peeks.origins?.current[active];
    function place() {
      const panels = Array.from(
        document.querySelectorAll('.canvas-stage:not([inert]) .canvas-tile.center'),
        (card) => card.getBoundingClientRect(),
      );
      const origin =
        source?.rect && source.element.isConnected && source.element.getClientRects().length
          ? source.element.getBoundingClientRect()
          : source?.rect;
      const box = peekGeometry({ width: innerWidth, height: innerHeight }, panels, origin);
      Object.assign(host!.style, {
        left: box.left + 'px',
        top: box.top + 'px',
        width: box.width + 'px',
        height: box.height + 'px',
      });
    }
    place();
    const controller = new AbortController();
    const config = { signal: controller.signal };
    window.addEventListener('resize', place, config);
    const stage = document.querySelector('.canvas-stage');
    stage?.addEventListener('scroll', place, config);
    stage?.addEventListener('transitionend', place, config);
    const observer = new ResizeObserver(place);
    document.querySelectorAll('.canvas-tile.center').forEach((node) => observer.observe(node));
    return () => {
      controller.abort();
      observer.disconnect();
    };
  }, [depth, active, peeks.origins]);

  useLayoutEffect(() => {
    const selected = stack.current?.querySelector<HTMLElement>(
      '.peek:not([hidden]) [role=tab][aria-selected=true]',
    );
    selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [depth, active]);
  const closeAll = () => peeks.move({ depth: 0 });
  useLayoutEffect(() => {
    if (depth < 2) return;
    function shortcut(event: KeyboardEvent) {
      if (
        !closeAllShortcut(event) ||
        editing(event.target) ||
        document.querySelector('dialog[open]') ||
        document.querySelector('.demo-host') ||
        stack.current?.closest('[inert]')
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      closeAll();
    }
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  });
  if (!depth) return null;
  function switchTab(index: number) {
    peeks.select?.(index);
    requestAnimationFrame(() => {
      const tab = stack.current?.querySelector<HTMLElement>('.peek:not([hidden]) [aria-selected=true]');
      tab?.focus({ preventScroll: true });
    });
  }
  return (
    <div ref={stack} data-peek-stack="">
      {items.map((item, index) => (
        <section
          ref={componentRef('peek.panel')}
          key={index + item.entityId}
          className="peek squircle-lg"
          tabIndex={-1}
          hidden={active !== index}
          data-peek-depth={index + 1}
          data-peek-entity={item.entityId}
        >
          <CardClose panel title="Peek" close={() => peeks.move({ close: index })} />
          <header>
            {depth === 1 || index !== active ? (
              <small>Peek</small>
            ) : (
              <>
                <div
                  data-close-clip=""
                  aria-label="Peeks"
                  role="tablist"
                  onKeyDown={(event) => {
                    const target = {
                      ArrowLeft: (active + depth - 1) % depth,
                      ArrowRight: (active + 1) % depth,
                      Home: 0,
                      End: depth - 1,
                    };
                    if (!Object.hasOwn(target, event.key)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    switchTab(target[event.key as keyof typeof target]);
                  }}
                >
                  {items.map((entry, i) => (
                    <button
                      key={i}
                      role="tab"
                      title={entry.title}
                      tabIndex={active === i ? 0 : -1}
                      aria-selected={active === i}
                      onClick={() => switchTab(i)}
                    >
                      {entry.title}
                    </button>
                  ))}
                </div>
                <button
                  className="peek-clear"
                  aria-keyshortcuts="Alt+Shift+W Shift+Escape"
                  title="Close all · Alt+Shift+W or Shift+Esc"
                  onClick={closeAll}
                >
                  Close all
                </button>
              </>
            )}
          </header>
          <div className="peek-content" data-close-clip="">
            <h2>{item.title}</h2>
            {children(item)}
          </div>
          <footer>
            {(item.kind === 'goal' || item.kind === 'source') && (
              <button
                onClick={() => {
                  peeks.move('promote');
                  promote(item.entityId);
                }}
              >
                {item.kind === 'goal' ? 'Open Goal' : 'Promote to Center Focus'}
              </button>
            )}
            {item.kind === 'source' && openAlongside && alongside?.(item.entityId) && (
              <AlongsideButton open={() => openAlongside(item.entityId)} />
            )}
          </footer>
        </section>
      ))}
    </div>
  );
}
