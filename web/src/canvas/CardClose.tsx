import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef } from 'react';

const interactive = 'a,button,input,select,textarea,summary,[contenteditable],[role=button],[tabindex],audio,video,img,canvas,svg,iframe';

// Intersect actual line fragments, not the full-width block containing them.
function obstructed(scroller: HTMLElement, box: DOMRect) {
  const clip = scroller.getBoundingClientRect();
  const overlaps = (r: DOMRect) => Math.min(box.right, clip.right, r.right) > Math.max(box.left, clip.left, r.left)
    && Math.min(box.bottom, clip.bottom, r.bottom) > Math.max(box.top, clip.top, r.top);
  const range = document.createRange();
  const tree = document.createTreeWalker(scroller, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node instanceof Element) {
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

export function CardClose({ title, close }: { title: string; close: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const callback = useRef(close);
  useLayoutEffect(() => { callback.current = close; }, [close]);
  useLayoutEffect(() => {
    const button = ref.current!;
    const frame = button.parentElement!;
    const scroller = frame.querySelector<HTMLElement>('.card-scroll')!;
    let pressed: PointerEvent | null = null;
    let hover: PointerEvent | null = null;
    let blocked: boolean | undefined;
    function hide() {
      button.removeAttribute('data-reveal');
      pressed = null;
    }
    function reset() {
      hover = null;
      hide();
    }
    function invalidate() {
      blocked = undefined;
      // Scroll and layout notifications can follow the last pointer move.
      if (hover && !pressed) move(hover);
      else reset();
    }
    function selected() { return !document.getSelection()?.isCollapsed; }
    function selection() { if (selected()) hide(); }
    function check(event: PointerEvent) {
      const { clientX: x, clientY: y } = event;
      const bounds = frame.getBoundingClientRect();
      if (event.pointerType === 'touch' || x < bounds.right - 40 || y > bounds.top + 40 ||
        x > bounds.right || y < bounds.top || selected()) return false;
      button.style.pointerEvents = 'none';
      const beneath = document.elementFromPoint(x, y);
      button.style.removeProperty('pointer-events');
      if (!beneath || !frame.contains(beneath) || beneath.closest(interactive)) return false;
      if (blocked === undefined || event.type !== 'pointermove')
        blocked = obstructed(scroller, button.getBoundingClientRect());
      return !blocked;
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
    scroller.addEventListener('scroll', invalidate, options);
    scroller.addEventListener('load', invalidate, options);
    const resize = new ResizeObserver(invalidate);
    resize.observe(scroller);
    const mutation = new MutationObserver(invalidate);
    mutation.observe(scroller, { subtree: true, attributes: true, characterData: true, childList: true });
    return () => { controller.abort(); resize.disconnect(); mutation.disconnect(); };
  }, []);
  return <button ref={el => {
    ref.current = el;
    return componentRef('canvas.close', button => button.hasAttribute('data-reveal') ? 'visible' : 'hidden')(el);
  }} className="card-close squircle-sm" aria-label={'Close ' + title}
    onClick={event => { if (!event.detail) close(); }}>×</button>;
}
