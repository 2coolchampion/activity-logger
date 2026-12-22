import type { Entity } from '@activity-logger/core';
import { Icon } from '../Icon';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { actionRegistry } from './actions';
import { CardClose } from '../canvas/CardClose';
import { AlongsideButton } from '../canvas/Alongside';
import { PaletteTabs } from './PaletteTabs';
import { PaletteSearchInput } from './PaletteSearchInput';
import { PaletteCloseControl } from './PaletteCloseControl';
import './palette.css';

// Animate only the visible endpoint. The other one remains measurable for the return trip.
function moveSearch(dialog: HTMLDialogElement, opening: boolean) {
  const pill = dialog.querySelector<HTMLElement>('.palette-search');
  const launcher = document.querySelector<HTMLElement>('.palette-entry .palette-trigger');
  if (!pill || !launcher || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const [from, to] = opening ? [launcher, pill] : [pill, launcher];
  const start = from.getBoundingClientRect();
  to.getAnimations().forEach(animation => animation.cancel());
  const end = to.getBoundingClientRect();
  if (!start.width || !end.width) return;
  const x = start.left + start.width / 2 - end.left - end.width / 2;
  const y = start.top + start.height / 2 - end.top - end.height / 2;
  to.animate([
    { transform: `translate(${x}px, ${y}px) scale(${start.width / end.width}, ${start.height / end.height})` },
    { transform: 'none' },
  ], { duration: 230, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

export type Mode = 'Search' | 'Actions';
export function Modal({ name, close, children }: { name: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    moveSearch(dialog, true);
    dialog.querySelector<HTMLElement>('[data-initial]')?.focus();
    return () => {
      if (!dialog.open) return;
      moveSearch(dialog, false);
      dialog.close();
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>('.palette-trigger')?.focus();
    };
  }, []);
  return <dialog className="workspace-dialog squircle-xl" aria-label={name} ref={ref}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key !== 'Tab' || event.nativeEvent.isComposing) return;
      const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
        'button,input,select,textarea,summary,a[href],[tabindex="0"]',
      )].filter(el => !el.matches(':disabled') && el.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey ? event.target === first : event.target === last) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
    }}>
    {name !== 'Command palette' && <>
      <CardClose panel title="dialog" close={close} />
      <header><h2>{name}</h2></header>
    </>}
    {children}
  </dialog>;
}

type Props = {
  mode: Mode | 'Second note';
  switchMode: (mode: Mode) => void;
  query: string;
  change: (value: string) => void;
  results: readonly Entity[];
  selected?: string;
  select: (id?: string) => void;
  registry: ReturnType<typeof actionRegistry>;
  alongside: (id: string) => boolean;
  choose: (id: string, how: 'peek' | 'promote' | 'alongside') => void;
  close: () => void;
};

export function CommandPalette(props: Props) {
  const { mode, switchMode, query, results, registry, choose, alongside } = props;
  const search = mode !== 'Actions';
  const second = mode === 'Second note';
  const input = useRef<HTMLInputElement>(null);
  const actions = search ? [] : registry.match(query);
  const empty = !(search ? results.length : actions.length);
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const region = body.current!;
    const inner = content.current!;
    const dialog = region.closest('dialog')!;
    const measure = () => {
      if (!dialog.open) return;
      const style = getComputedStyle(dialog);
      const chrome = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      const fixed = Array.from(dialog.children).reduce((height, child) =>
        height + (child === region ? 0 : child.getBoundingClientRect().height),
        chrome + parseFloat(style.rowGap) * (dialog.children.length - 1));
      const available = Math.max(0, parseFloat(style.maxHeight) - fixed);
      region.style.height = Math.min(available, inner.offsetHeight) + 'px';
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(inner);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  const ids = search ? results.map(item => item.entityId) : actions.map(action => action.id);
  const selected = props.selected;
  const index = Math.max(0, ids.indexOf(selected ?? ''));
  const active = ids[index];
  const select = props.select;
  const rowId = (n: number) => 'command-option-' + n;
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, [mode]);
  useLayoutEffect(() => {
    if (selected !== active) select(active);
    if (!active) body.current!.scrollTop = 0;
    else document.getElementById(rowId(index))?.scrollIntoView({ block: 'nearest' });
  }, [active, index, mode, selected, select]);

  const options = ids.map((id, i) => {
    const action = actions[i];
    const item = results[i];
    const label = search ? item.title : action.label;
    const hint = search ? item.traits[0]?.name : action.hint ?? action.group;
    return <div key={id} role="option" id={rowId(i)} aria-selected={active === id}
      onPointerMove={event => {
        if (event.pointerType === 'mouse' && id !== active) select(id);
      }}
      aria-label={label} aria-checked={action?.checked} data-checked={action?.checked}
      onClick={() => {
        if (search) choose(id, second ? 'alongside' : 'promote');
        else { select(id); registry.dispatch(id); }
      }}
      onContextMenu={e => { if (search && !second) { e.preventDefault(); choose(id, 'peek'); } }}>
      <div className="option-text"><span>{label}</span><small>{hint}</small></div>
      {search && !second && <>
        <button aria-label="Peek" onClick={e => { e.stopPropagation(); choose(id, 'peek'); }}>Peek</button>
        {alongside(id) && <AlongsideButton open={() => choose(id, 'alongside')} />}
      </>}
      {action && <>
        {action.defaultKeys.map(key => <kbd key={key}>{key}</kbd>)}
        {action.checked !== undefined && <span className="check" aria-label={action.checked ? 'On' : 'Off'}>
          {action.checked && <Icon name="check" size={16} />}</span>}
      </>}
    </div>;
  });
  return <Modal name="Command palette" close={props.close}>
    <PaletteSearchInput
      closeControl={<PaletteCloseControl back={second} close={props.close} />}
      ref={input} data-initial="" className="palette-input" role="combobox"
      aria-label={second ? 'Find a second note' : search ? 'Search canvas' : 'Filter actions'}
      aria-autocomplete="list" aria-expanded={!empty} aria-controls="command-options"
      aria-activedescendant={active ? rowId(index) : undefined}
      autoComplete="off" spellCheck={false} value={query}
      placeholder={search ? 'Search notes or #traits' : 'Find an action'}
      onChange={event => {
        select(undefined);
        props.change(event.target.value);
      }} />
    <div className="palette-head">
      {second ? <strong>Open a note side-by-side</strong> :
        <PaletteTabs<Mode> label="Palette mode" options={['Search', 'Actions']}
          selected={mode} onChange={switchMode} />}
    </div>
    <div className="palette-body" ref={body}>
      <div className="palette-content" ref={content}>
        <div role="listbox" id="command-options" aria-label={mode}>{options}</div>
        {empty && <div className="palette-empty" role="status">
          {second ? 'No notes found' : search ? 'No matches' : 'No actions found'}
        </div>}
      </div>
    </div>
  </Modal>;
}
