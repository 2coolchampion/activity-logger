import { Icon } from '../Icon';
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { contextualLessons } from '@activity-logger/core/workspace';
import { childrenOf, componentRef, mounted, parentOf, resolveTarget, type Target } from './registry';
import { ComponentCard } from './ComponentCard';
import type { Learning } from './FeatureList';

export function inspectionBox(element: HTMLElement) {
  const { left, top, width, height } = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return { left, top, width, height, borderRadius: style.borderRadius, cornerShape: style.getPropertyValue('corner-shape') };
}

// Controls must join the topmost native dialog to remain interactive. Keep
// the registered instances in their original tree, including portal children.
export function useLayer() {
  const [layer, set] = useState<HTMLElement>(document.body);
  useLayoutEffect(() => {
    const find = () =>
      set([...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1) ?? document.body);
    find();
    const observer = new MutationObserver(find);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => observer.disconnect();
  }, []);
  return layer;
}
type Props = {
  learn: Learning;
  active: boolean;
  bubbles: boolean;
  close: () => void;
  inspect: () => void;
  opened: (id: string) => void;
};
export function Inspector({ learn, active, bubbles, close, inspect, opened }: Props) {
  const layer = useLayer();
  const [element, point] = useState<HTMLElement>();
  const [card, show] = useState(false);
  const [targets, update] = useState<Target[]>([]);
  const origin = useRef<HTMLElement | null>(null);
  const target = element && targets.some((t) => t.element === element) ? resolveTarget([element]) : undefined;
  function select(row?: Target) {
    if (!row || !resolveTarget([row.element])) return;
    if (!active) inspect();
    point(row.element);
    show(true);
    opened(row.id);
  }
  function leave() {
    if (card) {
      show(false);
      return;
    }
    show(false);
    point(undefined);
    close();
    origin.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (active) origin.current = document.activeElement as HTMLElement;
    else {
      point(undefined);
      show(false);
    }
  }, [active]);
  useLayoutEffect(() => {
    if (!active && !bubbles) return;
    let frame = 0;
    function measure() {
      const next = mounted(layer).filter(
        (t) => !t.element.closest('[data-inspector]') && t.element.getClientRects().length,
      );
      update(next);
      if (element && !next.some((t) => t.element === element)) {
        point(undefined);
        show(false);
      }
    }
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    measure();
    const observer = new MutationObserver((events) => {
      if (events.some((e) => !(e.target as Element).closest?.('[data-inspector]'))) schedule();
    });
    observer.observe(layer, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        'hidden',
        'inert',
        'aria-selected',
        'data-state',
        'data-active',
        'data-selected',
        'data-reveal',
      ],
    });
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [active, bubbles, layer, element]);
  const parent = target && parentOf(target, document);
  const child = target && childrenOf(target, document)[0];
  const trail: Target[] = [];
  for (let row = target; row && !trail.includes(row); row = parentOf(row, document)) trail.unshift(row);
  useLayoutEffect(() => {
    if (!active) return;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    const controls = (e: Event) => e.target instanceof Element && !!e.target.closest('[data-inspector]');
    const swallow = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    document.body.classList.add('inspecting');
    window.addEventListener(
      'pointermove',
      (e) => {
        if (!controls(e) && !card) {
          const hit = resolveTarget(e.composedPath());
          if (hit) point(hit.element);
          else if (
            e.target instanceof Element &&
            e.target.closest('.protected,.key-debugger ol,[data-private],textarea,audio,video,img')
          )
            point(undefined);
        }
      },
      options,
    );
    for (const name of [
      'pointerdown',
      'pointerup',
      'mousedown',
      'mouseup',
      'contextmenu',
      'dblclick',
      'click',
      'auxclick',
      'submit',
    ]) {
      window.addEventListener(
        name,
        (e) => {
          if (controls(e) || (e.target instanceof Element && e.target.closest('.live-guide'))) return;
          swallow(e);
          if (name === 'click' && !card) select(resolveTarget(e.composedPath()));
        },
        options,
      );
    }
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') {
          swallow(e);
          leave();
          return;
        }
        if (controls(e) && ['Tab', 'Enter', ' '].includes(e.key)) return;
        if (card && e.key === 'Tab') {
          const first = layer.querySelector<HTMLElement>('.component-card button');
          swallow(e);
          first?.focus();
          return;
        }
        swallow(e);
        if (card) return;
        if (e.key === 'Enter' || e.key === ' ') select(target);
        if (e.key === 'ArrowLeft' && parent) point(parent.element);
        if (e.key === 'ArrowRight' && child) point(child.element);
        if (['Tab', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          const delta = e.key === 'ArrowUp' || e.shiftKey ? -1 : 1;
          const next =
            targets[
              (targets.findIndex((t) => t.element === element) + delta + targets.length) % targets.length
            ];
          if (next) {
            point(next.element);
            next.element.scrollIntoView({ block: 'nearest' });
          }
        }
      },
      options,
    );
    return () => {
      events.abort();
      document.body.classList.remove('inspecting');
    };
  });
  return createPortal(
    <div data-inspector="">
      {bubbles &&
        !card &&
        targets.map((t, i) => {
          const r = t.element.getBoundingClientRect();
          if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return null;
          const count = contextualLessons(learn.directory.rows, t.id).length;
          return (
            <button
              key={i}
              className="lesson-count"
              style={{ left: Math.min(innerWidth - 28, r.right - 12), top: Math.max(2, r.top - 8) }}
              aria-label={t.id + ' · ' + count + ' lessons'}
              onClick={() => select(t)}
            >
              {count}
            </button>
          );
        })}
      {active && (
        <>
          {target && <div className="inspection-box" style={inspectionBox(target.element)} />}
          <nav
            className="inspect-tools"
            ref={componentRef('learn.inspector')}
            aria-label="Inspect UI Element"
          >
            <button className="icon-button" disabled={!parent} aria-label="Parent component" onClick={() => point(parent?.element)}>
              <Icon name="back" />
            </button>
            {target
              ? trail.map((row) => (
                  <button key={row.id} onClick={() => select(row)}>
                    {row.id}
                  </button>
                ))
              : 'Point at a control or press Tab'}
            <button className="icon-button" disabled={!child} aria-label="Child component" onClick={() => point(child?.element)}>
              <Icon name="forward" />
            </button>
            <button
              onClick={() => {
                show(false);
                close();
              }}
            >
              Exit inspector
            </button>
          </nav>
          {card && target && <ComponentCard target={target} learn={learn} back={() => show(false)} />}
        </>
      )}
    </div>,
    layer,
  );
}
