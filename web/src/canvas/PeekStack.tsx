import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';

import { restoreControl } from './LocalEditor';

export interface PeekExtensionHooks {
  renderPeekHeader?: (item: AuthorizedCanvasItem) => ReactNode;
  renderPeekFooter?: (item: AuthorizedCanvasItem) => ReactNode;
  onPeekOpen?: (id: string) => void;
  onPeekClose?: (id: string) => void;
}

type Action = { open: string } | { depth: number } | { allowed: (id: string) => boolean } | 'escape' | 'promote';
export function peekPath(path: string[], action: Action) {
  if (action === 'escape') return path.slice(0, -1);
  if (action === 'promote') return [];
  if ('open' in action) return [...path, action.open];
  if ('depth' in action) return path.slice(0, action.depth);
  const hidden = path.findIndex(id => !action.allowed(id));
  return hidden < 0 ? path : path.slice(0, hidden);
}

export function usePeeks(hooks: PeekExtensionHooks) {
  const [path, setPath] = useState<string[]>([]);
  const origins = useRef<HTMLElement[]>([]);
  function move(action: Action) {
    const next = peekPath(path, action);
    if (next === path) return;
    if (next.length > path.length) {
      origins.current.push(document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
      hooks.onPeekOpen?.(next.at(-1)!);
    } else {
      const [origin] = origins.current.splice(next.length);
      const restricted = typeof action === 'object' && 'allowed' in action;
      if (!restricted) {
        path.slice(next.length).reverse().forEach(id => hooks.onPeekClose?.(id));
        if (action !== 'promote' && origin?.isConnected) restoreControl(origin);
      }
    }
    setPath(next);
  }
  return { path, move, open: (open: string) => move({ open }) };
}

export function PeekStack({ peeks, items, hooks, promote, children }: {
  peeks: ReturnType<typeof usePeeks>; items: AuthorizedCanvasItem[]; hooks: PeekExtensionHooks;
  promote: (id: string) => void; children: (item: AuthorizedCanvasItem) => ReactNode;
}) {
  const stack = useRef<HTMLDivElement>(null);
  const depth = items.length;
  const previous = useRef(0);
  useLayoutEffect(() => {
    if (depth > previous.current) stack.current?.querySelector<HTMLElement>('[data-peek-depth]:last-child')?.focus({ preventScroll: true });
    previous.current = depth;
  }, [depth]);
  if (!depth) return null;
  return <div ref={stack} data-peek-stack="">
    {items.map((item, index) => <section key={index + item.entityId} className="peek" tabIndex={-1}
      data-peek-depth={index + 1} data-peek-entity={item.entityId} data-paste-target="peek"
      style={{ zIndex: 100 + index, right: 18 + Math.min(index, 4) * 8 }}>
      <header>
        <div aria-label="Peek breadcrumbs">{items.slice(0, index + 1).map((crumb, i) =>
          <button key={i} onClick={() => peeks.move({ depth: i + 1 })}>{crumb.title}</button>)}</div>
        <button aria-label="Close Peek" onClick={() => peeks.move('escape')}>×</button>
      </header>
      {hooks.renderPeekHeader?.(item)}
      <h2>{item.title}</h2>
      {children(item)}
      <button onClick={() => { peeks.move('promote'); promote(item.entityId); }}>Promote to Center Focus</button>
      {hooks.renderPeekFooter?.(item)}
    </section>)}
  </div>;
}
