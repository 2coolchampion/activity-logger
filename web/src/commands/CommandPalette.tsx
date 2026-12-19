import { Icon } from '../Icon';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { badge, type Summary } from '../goals/goalNavigation';
import type { actionRegistry } from './actions';
import './palette.css';

export type Mode = 'Search' | 'Actions';
export const mac = () => /Mac|iPhone|iPad/.test(navigator.platform);
export const modifier = () => mac() ? '⌘' : 'Ctrl';

export function Modal({ name, close, children }: { name: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial]')?.focus();
    return () => {
      dialog.close();
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>('.palette-trigger')?.focus();
    };
  }, []);
  return <dialog className="workspace-dialog squircle-xl" aria-label={name} ref={ref}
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
    {name !== 'Command palette' && <header><h2>{name}</h2><button className="icon-button" aria-label="Close dialog" onClick={close}><Icon name="close" /></button></header>}
    {children}
  </dialog>;
}

type Props = {
  mode: Mode;
  switchMode: (mode: Mode) => void;
  draft: string;
  setDraft: (value: string) => void;
  help?: () => void;
  hints?: ReactNode;
  keysFor: (action: string) => string[];
  query: string;
  change: (value: string) => void;
  results: Summary[];
  picker?: 'Add to Workflow' | 'Connect to…';
  create?: () => void;
  selected?: string;
  select: (id?: string) => void;
  registry: ReturnType<typeof actionRegistry>;
  alongside: (id: string) => boolean;
  choose: (id: string, how: 'peek' | 'promote' | 'alongside') => void;
  close: () => void;
};

export function CommandPalette(props: Props) {
  const { mode, switchMode, query, results, registry, choose, alongside } = props;
  const search = mode === 'Search';
  const { draft, setDraft } = props;
  const input = useRef<HTMLInputElement>(null);
  const actions = search ? [] : registry.match(draft);
  const ids = search ? results.map(item => item.entityId) : actions.map(action => action.id);
  const selected = props.selected;
  const index = Math.max(0, ids.indexOf(selected ?? ''));
  const active = ids[index];
  const select = props.select;
  const rowId = (n: number) => 'command-option-' + n;
  useLayoutEffect(() => { input.current?.focus(); }, [mode]);
  useLayoutEffect(() => {
    if (selected !== active) select(active);
    if (active) document.getElementById(rowId(index))?.scrollIntoView({ block: 'nearest' });
  }, [active, index, mode, selected]);

  const goalCount = search ? results.filter(item => item.kind === 'goal').length : 0;
  const options = ids.map((id, i) => {
    const action = actions[i];
    const item = results[i];
    const label = search ? item.title : action.label;
    const hint = search ? item.kind === 'source' ? '#' + item.card.traits[0] : badge(item)
      : action.hint ?? action.group;
    return <div key={id} ref={search ? componentRef('search.result', active === id ? 'selected' : 'idle') : undefined} role="option" id={rowId(i)} aria-selected={active === id}
      aria-label={label} aria-checked={action?.checked} data-checked={action?.checked}
      onClick={() => search ? choose(id, 'promote') : registry.dispatch(id)}
      onContextMenu={e => { if (search && !props.picker) { e.preventDefault(); choose(id, 'peek'); } }}>
      <div className="option-text"><span>{label}</span><small>{hint}</small></div>
      {search && !props.picker && item.kind !== 'goal' && <>
        <button aria-label="Peek" onClick={e => { e.stopPropagation(); choose(id, 'peek'); }}>Peek</button>
        {alongside(id) && <button aria-label="Open alongside"
          onClick={e => { e.stopPropagation(); choose(id, 'alongside'); }}>Alongside</button>}
      </>}
      {action && <>
        {action.defaultKeys.map(key => <kbd key={key}>{key}</kbd>)}
        {action.checked !== undefined && <span className="check" aria-label={action.checked ? 'On' : 'Off'}>
          {action.checked && <Icon name="check" size={16} />}</span>}
      </>}
    </div>;
  });
  return <Modal name="Command palette" close={props.close}>
    <div className="palette-head">
      {props.picker ? <strong>{props.picker}</strong> : <div className="mode-switch" data-mode={mode}>
        {(['Search', 'Actions'] as const).map(tab =>
          <button key={tab} aria-pressed={tab === mode} onClick={() => switchMode(tab)}>{tab}</button>)}
      </div>}
      {props.create && <button onClick={props.create}>Quick Create</button>}
      {props.help && <button className="icon-button palette-help" onClick={() => { input.current?.focus(); props.help?.(); }} aria-label="Keybinding Help"><Icon name="help" /></button>}
      <button onClick={props.close} aria-label="Close palette"><kbd>Esc</kbd></button>
    </div>
    <input ref={el => {
      input.current = el;
      return componentRef(search ? 'palette.search' : 'palette.actions', search ? active ? 'results' : 'empty' : 'open')(el);
    }} data-initial="" role="combobox" aria-label={search ? 'Search canvas' : 'Filter actions'}
      aria-autocomplete="list" aria-expanded="true" aria-controls="command-options"
      aria-activedescendant={active ? rowId(index) : undefined}
      autoComplete="off" spellCheck={false} value={search ? query : draft}
      placeholder={search ? 'Search notes, #traits or visual facets' : 'Find an action'}
      onChange={event => {
        select(undefined);
        if (search) props.change(event.target.value);
        else setDraft(event.target.value);
      }} />
    <div ref={search ? componentRef('search.results', active ? 'selected' : 'empty') : undefined} role="listbox" id="command-options" aria-label={mode}>
      {goalCount > 0 && <div role="group" aria-label="Goals">
        <h3 className="result-group">Goals</h3>
        {options.slice(0, goalCount)}
      </div>}
      {goalCount > 0 && goalCount < options.length && <h3 className="result-group">Other Entities</h3>}
      {options.slice(goalCount)}
    </div>
    {!active && <p role="status">{search ? 'No matches' : 'No actions found'}</p>}
    <small className="key-guide">
      {search && active && !props.picker && <>
        {props.keysFor('result.open').map(key => <span key={key}><kbd>{key}</kbd> Open</span>)}
        {results[index]?.kind !== 'goal' && props.keysFor('result.peek').map(key => <span key={key}><kbd>{key}</kbd> Peek</span>)}
        {alongside(active) && props.keysFor('result.alongside').map(key => <span key={key}><kbd>{key}</kbd> Alongside</span>)}
      </>}
      {!search && props.keysFor('palette.search').map(key => <span key={key}><kbd>{key}</kbd> Search</span>)}
    </small>
    {props.hints}
  </Modal>;
}
