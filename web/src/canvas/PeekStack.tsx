import { AlongsideButton } from './Alongside';
import { CardClose } from './CardClose';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Summary } from '../goals/goalNavigation';

type Action =
  | { close: number }
  | { open: string }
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
  const origins = useRef<{ element: HTMLElement; rect?: DOMRect }[]>([]);
  function move(action: Action) {
    const next = peekPath(path, action);
    if (next === path) return;
    if (typeof action === 'object' && 'close' in action && action.close < path.length - 1) {
      // The child inherits this level's return target when its parent disappears.
      origins.current.splice(action.close + 1, 1);
    } else if (next.length > path.length) {
      const element = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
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
    setPath(next);
  }
  return { path, move, origins, open: (open: string) => move({ open }) };
}

type StackProps = {
  peeks: Pick<ReturnType<typeof usePeeks>, 'path' | 'move' | 'open'> &
    Partial<Pick<ReturnType<typeof usePeeks>, 'origins'>>;
  items: Summary[];
  promote: (id: string) => void;
  children: (item: Summary) => ReactNode;
  alongside?: (id: string) => boolean;
  openAlongside?: (id: string) => void;
};

export type PeekLayoutProps = Omit<StackProps, 'peeks'> & {
  close: (index: number) => void;
  closeAll: () => void;
  breadcrumb: (index: number) => void;
  bounds: (index: number) => {
    origin?: DOMRect;
    side?: 'left' | 'right';
    panel?: DOMRect;
    canvas?: DOMRect;
  };
};

export function PeekStack({ peeks, promote, ...props }: StackProps) {
  return (
    <PeekLayout
      {...props}
      bounds={(index) => {
        const source = peeks.origins?.current[index];
        const origin =
          source?.rect && source.element.isConnected ? source.element.getBoundingClientRect() : source?.rect;
        return {
          origin,
          side: origin && (origin.left + origin.width / 2 < innerWidth / 2 ? 'left' : 'right'),
          panel: document.querySelector('.canvas-tile.center[data-active=true]')?.getBoundingClientRect(),
          canvas: document.querySelector('.canvas-stage')?.getBoundingClientRect(),
        };
      }}
      promote={(id) => {
        peeks.move('promote');
        promote(id);
      }}
      close={(close) => peeks.move({ close })}
      closeAll={() => peeks.move({ depth: 0 })}
      breadcrumb={(index) => peeks.move({ depth: index + 1 })}
    />
  );
}

function PeekLayout({
  items,
  promote,
  alongside,
  openAlongside,
  children,
  close,
  closeAll,
  breadcrumb,
}: PeekLayoutProps) {
  const stack = useRef<HTMLDivElement>(null);
  const depth = items.length;
  const previous = useRef(0);
  useLayoutEffect(() => {
    const last = stack.current?.querySelector<HTMLElement>('[data-peek-depth]:last-child');
    if (depth > previous.current || document.activeElement === document.body) last?.focus({ preventScroll: true });
    last?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    previous.current = depth;
  }, [depth]);
  if (!depth) return null;
  return (
    <div ref={stack} data-peek-stack="">
      {depth > 1 && (
        <button className="peek-clear" onClick={closeAll}>
          Close all
        </button>
      )}
      <div className="peek-row">
        {items.map((item, index) => (
          <section
            ref={componentRef('peek.panel')}
            key={index + item.entityId}
            className="peek squircle-lg"
            tabIndex={-1}
            data-peek-depth={index + 1}
            data-peek-entity={item.entityId}
          >
            <CardClose panel title="Peek" close={() => close(index)} />
            <header>
              <div data-close-clip="" aria-label="Peek breadcrumbs">
                {items.slice(0, index + 1).map((crumb, i) => (
                  <button key={i} onClick={() => breadcrumb(i)}>
                    {crumb.title}
                  </button>
                ))}
              </div>
            </header>
            <div className="peek-content" data-close-clip="">
              <h2>{item.title}</h2>
              {children(item)}
              {(item.kind === 'goal' || item.kind === 'source') && (
                <button onClick={() => promote(item.entityId)}>
                  {item.kind === 'goal' ? 'Open Goal' : 'Promote to Center Focus'}
                </button>
              )}
              {item.kind === 'source' && openAlongside && alongside?.(item.entityId) && (
                <AlongsideButton open={() => openAlongside(item.entityId)} />
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
