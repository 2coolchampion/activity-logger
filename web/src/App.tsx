import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useHotkey, useHotkeys } from '@tanstack/react-hotkeys';
import type { GraphEntity, GraphEntityDetail } from '@activity-logger/core';
import { createEntity, getEntity, listEntities, patchEntity } from './api';
import { canOpenAlongside } from './canvas/Alongside';
import CanvasWorkspace from './canvas/CanvasWorkspace';
import { PeekStack, usePeeks } from './canvas/PeekStack';
import { discovery } from './entities';
import { dismissShortcuts, initialState, navigate } from './canvas/navigation';
import { CommandPalette, type Mode } from './commands/CommandPalette';
import { EntityCard } from './library/EntityCard';
import { Icon } from './Icon';

export default function App() {
  const [state, dispatch] = useReducer(navigate, initialState);
  const { activeId, focusIds } = state;
  const [items, setItems] = useState<GraphEntity[]>([]);
  const [details, setDetails] = useState(new Map<string, GraphEntityDetail>());
  const [version, refresh] = useReducer(n => n + 1, 0);
  const [error, setError] = useState('');
  const [palette, show] = useState<Mode>();
  const [selected, select] = useState<string>();
  const file = useRef<HTMLInputElement>(null);
  const peeks = usePeeks();
  const previous = useRef(initialState);

  useEffect(() => {
    let current = true;
    async function load() {
      if (activeId && previous.current !== state) {
        previous.current = state;
        await patchEntity(activeId, { opened: true });
      }
      const ids = new Set([...focusIds, ...peeks.path]);
      const [all, visible] = await Promise.all([listEntities(), Promise.all([...ids].map(getEntity))]);
      if (!current) return;
      setItems(all);
      setDetails(new Map(visible.map(item => [item.id, item])));
      setError('');
    }
    load().catch(error => { if (current) setError(error.message); });
    return () => { current = false; };
  }, [state, version, peeks.path]);

  const open = (id: string) => dispatch({ type: 'promote', id });
  const alongside = (id: string) => dispatch({ type: 'alongside', id });
  const allows = (id: string) => canOpenAlongside(focusIds, id);
  async function create() {
    try { open((await createEntity({ title: 'Untitled' })).id); }
    catch (error) { setError(String(error)); }
  }

  const global = { ignoreInputs: true, requireReset: true };
  useHotkey('Mod+/', () => show('Search'), {
    ...global, meta: { name: 'Search', description: 'Browse roots or search all entities' },
  });
  useHotkey('Mod+K', () => show('Actions'), {
    ...global, meta: { name: 'Actions', description: 'Run a command' },
  });
  useHotkeys(dismissShortcuts(!!palette, peeks.path.length, activeId,
    () => dispatch({ type: 'close', id: activeId! }),
    () => peeks.move('escape'), () => peeks.move({ depth: 0 })));

  const { recent, roots } = useMemo(() => discovery(items), [items]);
  const active = activeId ? details.get(activeId) : undefined;
  return <main className="canvas-shell" onKeyDown={event => {
    const field = event.target;
    if (!palette && event.key === 'Escape' && !event.nativeEvent.isComposing && field instanceof HTMLElement &&
        (field.matches('input, textarea, select') || field.isContentEditable)) {
      event.stopPropagation();
      field.blur();
    }
  }}>
    <div className="palette-entry">
      <button className="palette-trigger" onClick={() => show('Search')}>
        <Icon name="search" /><span>Search or run command...</span>
      </button>
    </div>
    {error && <div role="alert" className="canvas-error">{error}<button onClick={refresh}>Retry</button></div>}
    {!activeId ? <div className="canvas-stage">
      <div className="discovery">
        <button className="primary" onClick={create}><Icon name="plus" />New Entity</button>
        {[{ title: 'Recently Worked On', rows: recent }, { title: 'Root Nodes', rows: roots }].map(group =>
          <section key={group.title} aria-label={group.title}>
            <h2>{group.title}</h2>
            {!group.rows.length && <small>{group.rows === roots ? 'Mark an entity as a root to pin it here.' : 'No recent work yet.'}</small>}
            {group.rows.map(item => <div key={item.id} className="entity-row">
              <button onClick={() => open(item.id)}
                onContextMenu={e => { e.preventDefault(); peeks.open(item.id, e.currentTarget); }}>{item.title}</button>
              <button onClick={e => peeks.open(item.id, e.currentTarget)}>Peek</button>
            </div>)}
          </section>)}
      </div>
    </div> : <CanvasWorkspace items={items} details={details} state={state} dispatch={dispatch}
      peek={peeks.open} selected={palette ? selected : undefined}>
      {item => <EntityCard item={item} open={open} peek={peeks.open} edit={{
        items, refresh, file: item.id === activeId ? file : undefined,
        deleted: () => {
          dispatch({ type: 'close', id: item.id });
          peeks.move({ allowed: id => id !== item.id });
        },
      }} />}
    </CanvasWorkspace>}
    <PeekStack peeks={peeks} items={peeks.path.flatMap(id => details.get(id) ?? [])}
      promote={open} alongside={allows} openAlongside={alongside}>
      {item => <EntityCard item={item} open={open} peek={peeks.open} />}
    </PeekStack>
    {palette && <CommandPalette mode={palette} switchMode={show} close={() => show(undefined)}
      items={items} active={active} split={focusIds.length === 1} select={select}
      create={create} attach={() => file.current?.click()} refresh={refresh}
      choose={(id, how) => {
        if (how === 'peek') peeks.open(id);
        else if (how === 'alongside') alongside(id);
        else open(id);
      }} />}
  </main>;
}
