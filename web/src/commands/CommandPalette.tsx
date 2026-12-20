import { snapshot } from '../workspace/runtime';
import { Icon } from '../Icon';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { badge, type Summary } from '../goals/goalNavigation';
import type { actionRegistry, PalettePage } from './actions';
import { CardClose } from '../canvas/CardClose';
import { FeatureList, type Learning } from '../learn/FeatureList';
import { categories, KeymapEditor } from '../keys/KeymapEditor';
import type { Library } from '../library/LibraryGate';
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
export function Modal({ name, close, children, suspended }: { suspended?: boolean; name: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const resume = useRef<ReturnType<typeof snapshot>>(undefined);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (suspended) {
      // Release native modality before DemoHost snapshots the live canvas.
      // Only a normal return will reopen this mounted page.
      resume.current = snapshot(dialog);
      dialog.close();
      return;
    }
    dialog.showModal();
    if (!resume.current) moveSearch(dialog, true);
    if (resume.current) {
      resume.current();
      resume.current = undefined;
    } else dialog.querySelector<HTMLElement>('[data-initial]')?.focus();
  }, [suspended]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    return () => {
      if (!dialog.open) return;
      moveSearch(dialog, false);
      dialog.close();
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>('.palette-trigger')?.focus();
    };
  }, []);
  return <dialog className="workspace-dialog squircle-xl" aria-label={name} ref={ref} data-suspended={suspended || undefined}
    onCancel={event => event.preventDefault()}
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
      {name !== 'Quick Create' && <header><h2>{name}</h2></header>}
    </>}
    {children}
  </dialog>;
}

type Props = {
  mode: Mode | PalettePage;
  library: Library;
  learn: Learning;
  suspended: boolean;
  switchMode: (mode: Mode) => void;
  draft: string;
  setDraft: (value: string) => void;
  help?: () => void;
  hints?: ReactNode;
  keysFor: (action: string) => string[];
  query: string;
  change: (value: string) => void;
  previewSearch?: boolean;
  results: Summary[];
  picker?: 'Add to Workflow' | 'Connect to…' | 'Open a note side-by-side';
  create?: () => void;
  selected?: string;
  select: (id?: string) => void;
  registry: ReturnType<typeof actionRegistry>;
  alongside: (id: string) => boolean;
  choose: (id: string, how: 'peek' | 'promote' | 'alongside') => void;
  close: () => void;
  dismiss: () => void;
};

export function CommandPalette(props: Props) {
  const { mode, switchMode, query, results, registry, choose, alongside } = props;
  const search = mode === 'Search' || mode === 'Second note';
  const features = mode === 'Feature List / Changelog';
  const shortcuts = mode === 'Keyboard Shortcuts';
  const panel = features || shortcuts;
  const [flows, group] = useState(false);
  const [category, setCategory] = useState('All');
  const [filter, setFilter] = useState('');
  const { draft, setDraft } = props;
  const input = useRef<HTMLInputElement>(null);
  const actions = mode === 'Actions' ? registry.match(draft) : [];
  const empty = !panel && !(search ? results.length : actions.length);
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Measure both sections. Results can shrink while help is docked, so use
  // their full scroll height even during the card's height transition.
  useLayoutEffect(() => {
    const region = body.current!;
    const inner = content.current!;
    const hints = region.querySelector<HTMLElement>('.which-key');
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
      const height = hints ? inner.scrollHeight + hints.offsetHeight : inner.offsetHeight;
      region.style.height = Math.min(available, height) + 'px';
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(inner);
    if (hints) observer.observe(hints);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [!!props.hints]);
  const ids = search ? results.map(item => item.entityId) : actions.map(action => action.id);
  const selected = props.selected;
  const index = Math.max(0, ids.indexOf(selected ?? ''));
  const active = ids[index];
  const select = props.select;
  const rowId = (n: number) => 'command-option-' + n;
  function resetFilters() {
    setCategory('All');
    setFilter('');
    group(false);
  }
  useLayoutEffect(() => {
    resetFilters();
    input.current?.focus({ preventScroll: true });
  }, [mode]);
  useLayoutEffect(() => {
    if (panel) body.current!.scrollTop = 0;
  }, [panel, filter, category, flows]);
  useLayoutEffect(() => {
    if (panel) return;
    if (selected !== active) select(active);
    if (!active) body.current!.scrollTop = 0;
    else document.getElementById(rowId(index))?.scrollIntoView({ block: 'nearest' });
  }, [active, index, mode, selected, !!props.hints]);

  const goalCount = search ? results.filter(item => item.kind === 'goal').length : 0;
  const options = ids.map((id, i) => {
    const action = actions[i];
    const item = results[i];
    const label = search ? item.title : action.label;
    const hint = search ? item.kind === 'source' ? '#' + item.card.traits[0] : badge(item)
      : action.hint ?? action.group;
    return <div key={id} ref={search ? componentRef('search.result', active === id ? 'selected' : 'idle') : undefined} role="option" id={rowId(i)} aria-selected={active === id}
      onPointerMove={props.previewSearch ? event => {
        if (event.pointerType === 'mouse' && id !== active) select(id);
      } : undefined}
      aria-label={label} aria-checked={action?.checked} data-checked={action?.checked}
      onClick={() => {
        if (search) choose(id, mode === 'Second note' ? 'alongside' : 'promote');
        else { select(id); registry.dispatch(id); }
      }}
      onContextMenu={e => { if (search && !props.picker) { e.preventDefault(); choose(id, 'peek'); } }}>
      <div className="option-text"><span>{label}</span><small>{hint}</small></div>
      {search && !props.picker && item.kind !== 'goal' && <>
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
  return <Modal name="Command palette" close={props.close} suspended={props.suspended}>
    <PaletteSearchInput
      closeControl={<PaletteCloseControl back={panel || mode === 'Second note'} close={props.close} />}
      ref={el => {
        input.current = el;
        if (panel) return;
        return componentRef(search ? 'palette.search' : 'palette.actions', search ? active ? 'results' : 'empty' : 'open')(el);
      }} data-initial="" className="palette-input" role={panel ? 'searchbox' : 'combobox'}
      aria-label={features ? 'Find a lesson' : shortcuts ? 'Filter shortcuts' : mode === 'Second note' ? 'Find a second note' : search ? 'Search canvas' : 'Filter actions'}
      aria-autocomplete={panel ? undefined : 'list'} aria-expanded={panel ? undefined : !empty}
      aria-controls={panel ? undefined : 'command-options'}
      aria-activedescendant={active ? rowId(index) : undefined}
      autoComplete="off" spellCheck={false} value={panel ? filter : search ? query : draft}
      placeholder={features ? 'Search features or shortcuts' : shortcuts ? 'Search actions, keys or conditions' :
        search ? 'Search notes, #traits or visual facets' : 'Find an action'}
      onChange={event => {
        if (panel) return setFilter(event.target.value);
        select(undefined);
        if (search) props.change(event.target.value);
        else setDraft(event.target.value);
      }} />
    <div className="palette-head" data-page={features ? 'features' : shortcuts ? 'shortcuts' : undefined}>
      {features ? <PaletteTabs label="Group features" options={['By component', 'By user flow']}
        selected={flows ? 'By user flow' : 'By component'} onChange={name => group(name === 'By user flow')} /> :
        shortcuts ? <PaletteTabs label="Shortcut category" options={categories} selected={category} onChange={setCategory} /> :
        props.picker ? <strong>{props.picker}</strong> :
        <PaletteTabs<Mode> label="Palette mode" options={['Search', 'Actions']}
          selected={search ? 'Search' : 'Actions'} onChange={switchMode} />}
      {props.create && <button onClick={props.create}>Quick Create</button>}
      {props.help && <button className="icon-button palette-help" aria-pressed={!!props.hints} onClick={() => { input.current?.focus(); props.help?.(); }} aria-label="Keybinding Help"><Icon name="help" /></button>}
    </div>
    <div className="palette-body" ref={body}>
      <div className="palette-content" ref={content}>
        {features ? <FeatureList learn={props.learn} flows={flows} filter={filter} /> :
          shortcuts ? props.library.workspace ?
            <KeymapEditor key={props.library.workspace.partition} library={props.library} close={props.dismiss}
              category={category} filter={filter} resetFilters={resetFilters} /> :
            <p>Refresh the library to edit shortcuts.</p> : <>
          <div ref={search ? componentRef('search.results', active ? 'selected' : 'empty') : undefined} role="listbox" id="command-options" aria-label={mode}>
            {goalCount > 0 && <div role="group" aria-label="Goals">
              <h3 className="result-group">Goals</h3>
              {options.slice(0, goalCount)}
            </div>}
            {goalCount > 0 && goalCount < options.length && <h3 className="result-group">Other Entities</h3>}
            {options.slice(goalCount)}
          </div>
          {empty ? <div className="palette-empty" role="status">
            {mode === 'Search' && !props.picker ? 'No matches' : mode === 'Actions' ? 'No actions found' : 'No notes found'}
          </div> : <small className="key-guide">
            {search && active && !props.picker && <>
              {props.keysFor('result.open').map(key => <span key={key}><kbd>{key}</kbd> Open</span>)}
              {results[index]?.kind !== 'goal' && props.keysFor('result.peek').map(key => <span key={key}><kbd>{key}</kbd> Peek</span>)}
              {alongside(active) && props.keysFor('result.alongside').map(key => <span key={key}><kbd>{key}</kbd> Alongside</span>)}
            </>}
            {!search && props.keysFor('palette.search').map(key => <span key={key}><kbd>{key}</kbd> Search</span>)}
          </small>}
        </>}
      </div>
      {props.hints}
    </div>
  </Modal>;
}
