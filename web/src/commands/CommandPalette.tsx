import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';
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
    {name !== 'Command palette' && <header><h2>{name}</h2><button aria-label="Close dialog" onClick={close}>×</button></header>}
    {children}
  </dialog>;
}

type Props = {
  mode: Mode;
  switchMode: (mode: Mode) => void;
  query: string;
  change: (value: string) => void;
  results: AuthorizedCanvasItem[];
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
  const [draft, setDraft] = useState('');
  const [actionId, setActionId] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const actions = search ? [] : registry.match(draft);
  const ids = search ? results.map(item => item.entityId) : actions.map(action => action.id);
  const selected = search ? props.selected : actionId;
  const index = Math.max(0, ids.indexOf(selected ?? ''));
  const active = ids[index];
  const select = search ? props.select : setActionId;
  const rowId = (n: number) => 'command-option-' + n;
  useLayoutEffect(() => { input.current?.focus(); }, [mode]);
  useLayoutEffect(() => {
    if (selected !== active) select(active);
    if (active) document.getElementById(rowId(index))?.scrollIntoView({ block: 'nearest' });
  }, [active, index, mode, selected]);

  return <Modal name="Command palette" close={props.close}>
    <div className="palette-head">
      <div className="mode-switch" data-mode={mode}>
        {(['Search', 'Actions'] as const).map(tab =>
          <button key={tab} aria-pressed={tab === mode} onClick={() => switchMode(tab)}>{tab}</button>)}
      </div>
      <button onClick={props.close} aria-label="Close palette"><kbd>Esc</kbd></button>
    </div>
    <input ref={input} data-initial="" role="combobox" aria-label={search ? 'Search canvas' : 'Filter actions'}
      aria-autocomplete="list" aria-expanded="true" aria-controls="command-options"
      aria-activedescendant={active ? rowId(index) : undefined}
      autoComplete="off" spellCheck={false} value={search ? query : draft}
      placeholder={search ? 'Search notes, #traits or visual facets' : 'Find an action'}
      onChange={event => {
        select(undefined);
        if (search) props.change(event.target.value);
        else setDraft(event.target.value);
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !active) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          select(ids[(index + (event.key === 'ArrowDown' ? 1 : -1) + ids.length) % ids.length]);
        } else if (event.key === 'Enter' && !event.repeat) {
          if (!search) registry.dispatch(active);
          else if (!event.altKey || alongside(active))
            choose(active, event.altKey ? 'alongside' : event.shiftKey ? 'peek' : 'promote');
        } else return;
        event.preventDefault();
      }} />
    <div role="listbox" id="command-options" aria-label={mode}>
      {ids.map((id, i) => {
        const action = actions[i];
        const item = results[i];
        const label = search ? item.title : action.label;
        return <div key={id} role="option" id={rowId(i)} aria-selected={active === id}
          aria-label={label} aria-checked={action?.checked} data-checked={action?.checked}
          onClick={() => search ? choose(id, 'promote') : registry.dispatch(id)}
          onContextMenu={e => { if (search) { e.preventDefault(); choose(id, 'peek'); } }}>
          <div className="option-text"><span>{label}</span>
            <small>{search ? '#' + item.traits[0] : action.hint ?? action.group}</small>
          </div>
          {search ? <>
            <button aria-label="Peek" onClick={e => { e.stopPropagation(); choose(id, 'peek'); }}>Peek</button>
            {alongside(id) && <button aria-label="Open alongside"
              onClick={e => { e.stopPropagation(); choose(id, 'alongside'); }}>Alongside</button>}
          </> : <>
            {action.defaultKeys.map(key => <kbd key={key}>{key}</kbd>)}
            {action.checked !== undefined && <span className="check" aria-label={action.checked ? 'On' : 'Off'}>
              {action.checked && '✓'}</span>}
          </>}
        </div>;
      })}
    </div>
    {!active && <p role="status">{search ? 'No matches' : 'No actions found'}</p>}
    {search && active && <small className="key-guide">↵ Open　 ⇧ ↵ Peek {alongside(active) && '　 Alt ↵ Alongside'}</small>}
    {!search && <small className="key-guide">{modifier()} /　Search</small>}
  </Modal>;
}
