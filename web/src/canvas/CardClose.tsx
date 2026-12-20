import { Icon } from '../Icon';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef } from 'react';
import './CardClose.css';

const interactive = 'a,button,input,select,textarea,summary,[contenteditable],[role=button],[tabindex],audio,video,img,canvas,svg,iframe';

// Intersect actual line fragments, not the full-width block containing them.
function obstructed(scroller: HTMLElement, button: HTMLButtonElement, ...boxes: DOMRect[]) {
  const clip = scroller.getBoundingClientRect();
  const overlaps = (r: DOMRect) => boxes.some(box => Math.min(box.right, clip.right, r.right) > Math.max(box.left, clip.left, r.left)
    && Math.min(box.bottom, clip.bottom, r.bottom) > Math.max(box.top, clip.top, r.top));
  const range = document.createRange();
  const tree = document.createTreeWalker(scroller, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node === button) return NodeFilter.FILTER_REJECT;
      if (node instanceof Element) {
        // Clipped breadcrumbs can extend behind the corner in layout coordinates.
        if (node.hasAttribute('data-close-clip') && !overlaps(node.getBoundingClientRect()))
          return NodeFilter.FILTER_REJECT;
        // Positioned descendants can overlap even when their parent does not.
        return node.matches(interactive) && overlaps(node.getBoundingClientRect())
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
      if (!node.textContent?.trim()) return NodeFilter.FILTER_SKIP;
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).some(overlaps) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  return !!tree.nextNode();
}

export function CardClose({ title, label, close, panel = false, targetRef }: {
  title: string; label?: string; close: () => void; panel?: boolean; targetRef?: ReturnType<typeof componentRef>;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const callback = useRef(close);
  const touch = useRef(false);
  useLayoutEffect(() => { callback.current = close; }, [close]);
  useLayoutEffect(() => {
    const button = ref.current!;
    const frame = button.parentElement!;
    const scroller = panel ? frame : frame.querySelector<HTMLElement>('.card-scroll')!;
    let pressed: PointerEvent | null = null;
    let hover: PointerEvent | null = null;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    function hide() {
      button.removeAttribute('data-reveal');
      button.style.removeProperty('transform');
      pressed = null;
    }
    function reset() {
      hover = null;
      hide();
    }
    function invalidate() {
      // Panels scroll as a whole. Pin the hit target to their visible corner.
      if (panel) button.style.top = (5 + frame.scrollTop) + 'px';
      // Scroll and layout notifications can follow the last pointer move.
      if (hover && !pressed) move(hover);
      else reset();
    }
    function selected() { return !document.getSelection()?.isCollapsed; }
    function selection() { if (selected()) hide(); }
    function check(event: PointerEvent) {
      const { clientX: x, clientY: y } = event;
      const bounds = frame.getBoundingClientRect();
      if (event.pointerType === 'touch' || x < bounds.right - 56 || y > bounds.top + 56 ||
        x > bounds.right || y < bounds.top || selected()) return false;
      button.style.pointerEvents = 'none';
      const beneath = document.elementFromPoint(x, y);
      button.style.removeProperty('pointer-events');
      if (!beneath || !frame.contains(beneath)) return false;
      // Peek itself is focusable. Only controls inside the frame obstruct the corner.
      const control = beneath.closest(interactive);
      if (control !== frame && frame.contains(control)) return false;
      // Keep the whole circle inside the corner, even at the outermost pixel.
      // offsetLeft/Top are the resting position, unaffected by the transition.
      const left = bounds.left + frame.clientLeft + button.offsetLeft;
      const top = bounds.top + frame.clientTop + button.offsetTop - frame.scrollTop;
      const size = button.offsetWidth;
      const follow = (distance: number) => reduced.matches ? 0 : Math.max(-3, Math.min(18, distance * .7));
      const dx = -follow(left + size / 2 - x);
      const dy = follow(y - top - size / 2);
      const current = button.getBoundingClientRect();
      // Check the entire sweep before starting a transition. A line or link
      // under either end (or between them) must stay selectable throughout.
      const sweep = new DOMRect(Math.min(current.left, left + dx), Math.min(current.top, top + dy),
        size + Math.abs(current.left - left - dx), size + Math.abs(current.top - top - dy));
      if (obstructed(scroller, button, sweep, new DOMRect(x - .5, y - .5, 1, 1))) return false;
      button.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      return true;
    }
    function move(e: PointerEvent) {
      hover = e.buttons || e.pointerType === 'touch' ? null : e;
      const dragging = e.buttons && (pressed?.pointerId !== e.pointerId || e.target !== button ||
        Math.hypot(pressed.clientX - e.clientX, pressed.clientY - e.clientY) > 4);
      if (dragging || !check(e)) hide();
      else button.dataset.reveal = '';
    }
    function down(e: PointerEvent) {
      hover = null;
      if (e.target === button && e.button === 0 && check(e)) pressed = e;
      else hide();
    }
    function up(e: PointerEvent) {
      const activate = pressed?.pointerId === e.pointerId && e.target === button && check(e);
      hide();
      if (activate) callback.current();
    }
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    frame.addEventListener('pointermove', move, options);
    frame.addEventListener('pointerdown', down, options);
    frame.addEventListener('pointerup', up, options);
    frame.addEventListener('pointerleave', reset, { signal: controller.signal });
    frame.addEventListener('pointercancel', reset, options);
    document.addEventListener('dragstart', reset, options);
    document.addEventListener('selectionchange', selection, options);
    document.fonts.addEventListener('loadingdone', invalidate, options);
    reduced.addEventListener('change', invalidate, options);
    scroller.addEventListener('scroll', invalidate, options);
    scroller.addEventListener('load', invalidate, options);
    const resize = new ResizeObserver(invalidate);
    resize.observe(scroller);
    const mutation = new MutationObserver(records => {
      // On panels the button lives inside the observed subtree.
      if (records.some(record => record.target !== button)) invalidate();
    });
    mutation.observe(scroller, { subtree: true, attributes: true, characterData: true, childList: true });
    return () => { controller.abort(); resize.disconnect(); mutation.disconnect(); };
  }, [panel]);
  return <button type="button" data-panel={panel || undefined} ref={el => {
    ref.current = el;
    if (panel) return targetRef?.(el);
    return componentRef('canvas.close', button => button.hasAttribute('data-reveal') ? 'visible' : 'hidden')(el);
  }} className="card-close" aria-label={label ?? 'Close ' + title}
    onPointerDown={event => { touch.current = panel && event.pointerType === 'touch'; }}
    onClick={event => { if (!event.detail || touch.current) close(); }}>
    <Icon name="close" />
  </button>;
}
