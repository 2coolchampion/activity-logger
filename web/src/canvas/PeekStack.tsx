import { AlongsideButton } from './Alongside';
import { CardClose } from './CardClose';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Summary } from '../goals/goalNavigation';

type Action = { open: string } | { depth: number } | { allowed: (id: string) => boolean } | 'escape' | 'promote';
export function peekPath(path: string[], action: Action) {
  if (action === 'escape') return path.slice(0, -1);
  if (action === 'promote') return [];
  if ('open' in action) return [...path, action.open];
  if ('depth' in action) return path.slice(0, action.depth);
  const hidden = path.findIndex(id => !action.allowed(id));
  return hidden < 0 ? path : path.slice(0, hidden);
}

export function usePeeks() {
  const [path, setPath] = useState<string[]>([]);
  const origins = useRef<HTMLElement[]>([]);
  function move(action: Action) {
    const next = peekPath(path, action);
    if (next === path) return;
    if (next.length > path.length) {
      origins.current.push(document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
    } else {
      const [origin] = origins.current.splice(next.length);
      if (action !== 'promote') {
        const restricted = typeof action === 'object' && 'allowed' in action;
        const target = !restricted && origin?.isConnected && !origin.closest('[hidden]') && origin !== document.body
          ? origin : document.querySelector<HTMLElement>('.palette-trigger');
        target?.focus({ preventScroll: true });
      }
    }
    setPath(next);
  }
  return { path, move, open: (open: string) => move({ open }) };
}

export function PeekStack({ peeks, items, promote, alongside, openAlongside, children }: {
  peeks: ReturnType<typeof usePeeks>; items: Summary[];
  promote: (id: string) => void; children: (item: Summary) => ReactNode;
  alongside?: (id: string) => boolean; openAlongside?: (id: string) => void;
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
    {items.map((item, index) => <section ref={componentRef('peek.panel')} key={index + item.entityId} className="peek squircle-lg" tabIndex={-1}
      data-peek-depth={index + 1} data-peek-entity={item.entityId}
      style={{ zIndex: 100 + index, right: 12 + Math.min(index, 4) * 4 }}>
      <CardClose panel title="Peek" close={() => peeks.move('escape')} />
      <header>
        <div aria-label="Peek breadcrumbs">{items.slice(0, index + 1).map((crumb, i) =>
          <button key={i} onClick={() => peeks.move({ depth: i + 1 })}>{crumb.title}</button>)}</div>
      </header>
      <h2>{item.title}</h2>
      {children(item)}
      {(item.kind === 'goal' || item.kind === 'source') &&
        <button onClick={() => { peeks.move('promote'); promote(item.entityId); }}>
          {item.kind === 'goal' ? 'Open Goal' : 'Promote to Center Focus'}</button>}
      {item.kind === 'source' && openAlongside && alongside?.(item.entityId) &&
        <AlongsideButton open={() => openAlongside(item.entityId)} />}
    </section>)}
  </div>;
}
