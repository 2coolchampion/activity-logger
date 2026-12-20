import { useLayoutEffect, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import { Icon } from '../Icon';
import { measure, searchPhysics } from './searchPhysics';
import { starfield } from './starlight';

type Props = ComponentPropsWithRef<'input'> & { closeControl: ReactNode };

export function PaletteSearchInput({ closeControl, ...input }: Props) {
  const layer = useRef<HTMLDivElement>(null);
  const sync = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const effects = animate(layer.current!);
    sync.current = effects.sync;
    return effects.stop;
  }, []);
  useLayoutEffect(() => sync.current?.(), [input.value, input.placeholder]);

  return <div className="palette-search">
    <div className="palette-controls">
      <Icon name="search" />
      <input {...input} />
      {closeControl}
    </div>
    {/* Keep decorative pixels outside the close button's observed hit area. */}
    <div className="palette-effects" aria-hidden="true" ref={layer}>
      <canvas />
      <div className="search-glint" />
      <div className="search-clip">
        <span className="search-ruler" />
        <i className="search-caret" />
      </div>
    </div>
  </div>;
}

function animate(layer: HTMLDivElement) {
  const field = layer.parentElement!.querySelector('input')!;
  const canvas = layer.querySelector('canvas')!;
  const glint = layer.querySelector<HTMLElement>('.search-glint')!;
  const clip = layer.querySelector<HTMLElement>('.search-clip')!;
  const ruler = layer.querySelector<HTMLElement>('.search-ruler')!;
  const caret = layer.querySelector<HTMLElement>('.search-caret')!;
  const crests: HTMLElement[] = [];
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const reduced = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  let clock = searchPhysics();
  let drawSky: ReturnType<typeof starfield>;
  let layout: ReturnType<typeof measure>;
  let frame = 0, offset = 0, scroll = 0;
  let composing = false, dragging = false, dark = false;
  let value = field.value, placeholder = field.placeholder;
  let start = field.selectionStart, end = field.selectionEnd, direction = field.selectionDirection;

  function draw() {
    cancelAnimationFrame(frame);
    if (reduced.matches || !layout) return;
    const focused = document.activeElement === field;
    const visible = focused && !composing && start === end;
    const live = visible && !dragging;
    const state = clock.frame(performance.now(), live ? layout.paths : null);
    drawSky?.(state.waves, offset, dark);
    glint.style.opacity = String(state.glint * .85);
    layer.toggleAttribute('data-caret', visible);
    caret.style.opacity = visible && state.caret ? '1' : '0';
    while (crests.length < state.waves.length) {
      const crest = document.createElement('span');
      crest.className = 'search-crest';
      clip.insertBefore(crest, caret);
      crests.push(crest);
    }
    for (const [i, crest] of crests.entries()) {
      const wave = state.waves[i];
      crest.hidden = !wave;
      if (!wave) continue;
      if (crest.dataset.text !== layout.text) {
        crest.textContent = layout.text;
        crest.dataset.text = layout.text;
      }
      crest.style.opacity = String(wave.alpha);
      crest.style.transform = `translateX(${-scroll}px)`;
      crest.style.setProperty('--x', wave.x + 'px');
      crest.style.setProperty('--wake', -wave.direction * 12 + 'px');
      crest.style.filter = `blur(${wave.tail * 2.1}px)`;
    }
    if (live || state.waves.length) frame = requestAnimationFrame(draw);
  }

  // Scrolling can precede selectionchange on a long query. Only translate
  // the layer here so that sync can still see the previous caret position.
  function align() {
    const left = field.offsetLeft, width = field.clientWidth;
    scroll = field.scrollLeft;
    offset = left - scroll;
    clip.style.left = left + 'px';
    clip.style.width = width + 'px';
    const x = Math.min(width - 1.5, Math.max(0, layout.start - scroll));
    caret.style.transform = `translateX(${x}px)`;
  }

  function position() {
    layout = measure(field, ruler);
    align();
  }

  function sync() {
    const edited = value !== field.value || placeholder !== field.placeholder;
    if (!edited && start === field.selectionStart && end === field.selectionEnd &&
        direction === field.selectionDirection) return;
    const previous = layout?.start;
    value = field.value;
    placeholder = field.placeholder;
    start = field.selectionStart;
    end = field.selectionEnd;
    direction = field.selectionDirection;
    if (reduced.matches) return;
    position();
    clock.activity(performance.now(), edited ? undefined : previous, layout.start);
    draw();
  }

  function resize() {
    if (reduced.matches || !field.clientWidth) return;
    drawSky = starfield(canvas);
    position();
    draw();
  }
  function appearance() {
    const theme = document.documentElement.dataset.theme;
    dark = theme === 'dark' || (!theme && scheme.matches);
    if (reduced.matches) {
      cancelAnimationFrame(frame);
      layer.removeAttribute('data-caret');
      clock = searchPhysics();
    } else resize();
  }
  function pause() {
    clock.activity(performance.now());
  }
  function release() {
    if (!dragging) return;
    dragging = false;
    pause();
    sync();
    draw();
  }
  field.addEventListener('compositionstart', () => { composing = true; draw(); }, options);
  field.addEventListener('compositionend', () => { composing = false; pause(); sync(); draw(); }, options);
  field.addEventListener('pointerdown', () => { dragging = true; pause(); draw(); }, options);
  window.addEventListener('pointerup', release, options);
  window.addEventListener('pointercancel', release, options);
  field.addEventListener('keydown', event => {
    if (/^(ArrowLeft|ArrowRight|Home|End|Backspace|Delete)$/.test(event.key)) pause();
  }, options);
  field.addEventListener('beforeinput', pause, options);
  field.addEventListener('input', sync, options);
  field.addEventListener('scroll', () => {
    if (!reduced.matches && layout) { align(); draw(); }
  }, options);
  field.addEventListener('selectionchange', sync, options);
  document.addEventListener('selectionchange', sync, options);
  field.addEventListener('focus', draw, options);
  field.addEventListener('blur', draw, options);
  document.fonts.addEventListener('loadingdone', resize, options);
  reduced.addEventListener('change', appearance, options);
  scheme.addEventListener('change', appearance, options);
  const theme = new MutationObserver(appearance);
  theme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  const observer = new ResizeObserver(resize);
  observer.observe(field);
  appearance();
  return {
    sync,
    stop() {
      controller.abort();
      theme.disconnect();
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const crest of crests) crest.remove();
    },
  };
}
