import type { ActionId } from '@activity-logger/core/workspace';
import { useSyncExternalStore } from 'react';
import type { CanvasState } from '../canvas/navigation';

export type Action = {
  id: string;
  label: string;
  group: string;
  aliases?: string[];
  defaultKeys: string[];
  checked?: boolean;
  hint?: string;
  when: () => boolean;
  canRun: () => boolean;
  run: () => void;
};

// Code-owned diagnostic extensions live only for the lifetime of their caller.
// The disposer also invalidates commands held by an already-open palette.
const subscribers = new Set<() => void>();
let extensions: readonly Action[] = [];
const current = () => extensions;
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
export function registerAction(action: Action) {
  const id = 'diagnostics.' + action.id;
  if (extensions.some(entry => entry.id === id)) throw Error('Duplicate diagnostic');
  let live = true;
  const entry = { ...action, id, when: () => live && action.when() };
  extensions = [...extensions, entry];
  subscribers.forEach(listener => listener());
  return () => {
    live = false;
    extensions = extensions.filter(value => value !== entry);
    subscribers.forEach(listener => listener());
  };
}

export function useActions() {
  const diagnostics = useSyncExternalStore(subscribe, current);
  return actionRegistry(diagnostics);
}

export function actionRegistry(diagnostics = current()) {
  const entries = new Map(diagnostics.map(command => [command.id, command]));
  const eligible = (action: Action) => action.when() && action.canRun();
  return {
    registerAction(action: Action) {
      if (entries.has(action.id)) throw Error('Duplicate command');
      entries.set(action.id, action);
      return () => { if (entries.get(action.id) === action) entries.delete(action.id); };
    },
    match(query: string) {
      const term = query.trim().toLowerCase();
      return [...entries.values()].filter(action => eligible(action) &&
        [action.group + ' ' + action.label, ...action.aliases ?? []].some(name => name.toLowerCase().includes(term)));
    },
    dispatch(id: string) {
      const action = entries.get(id);
      if (!action || !eligible(action)) return false;
      action.run();
      return true;
    },
  };
}

// Only aggregate data crosses the clipboard boundary. Never spread a projection or state.
export function debugSnapshot({ mode, focusIds }: CanvasState, candidates: number, masked: boolean,
  online: boolean, layoutMs: number, topScore: number) {
  return JSON.stringify({ mode, centers: focusIds.length, candidates, masked, online,
    layoutMs: Math.round(layoutMs), topScore: masked ? 0 : Math.round(topScore * 100) / 100 });
}

export type Panel = 'Feature List / Changelog' | 'Keyboard Shortcuts' | 'Enable synced workspace' | 'Quick Create' | 'Memory Icon settings' | 'Workflow dialog' | 'Diagnostics';
export type Overlay = Panel | 'Search' | 'Actions' | 'Second note' | 'Status' | null;
export type PalettePage = 'Feature List / Changelog' | 'Keyboard Shortcuts' | 'Second note';

export function isPalettePage(overlay: Overlay): overlay is PalettePage {
  return overlay === 'Feature List / Changelog' || overlay === 'Keyboard Shortcuts' || overlay === 'Second note';
}

export function suspendCanvasMatches(overlay: Overlay, query: string, training: boolean) {
  // These filters are local. Keep a pending focus recommendation paused
  // even after Practice ends and returns to the same Features page.
  return training || (!query && (overlay === 'Feature List / Changelog' || overlay === 'Keyboard Shortcuts'));
}

export function splitAction(run: () => void, available: boolean): Action {
  return {
    id: 'alongside', label: 'Open a note side-by-side', group: 'Canvas',
    aliases: ['split', 'alongside', 'two'], run, defaultKeys: [],
    when: () => available, canRun: () => available,
  };
}

type Command = { run: () => void; canRun: () => boolean };
export type KeyCommands = Partial<Record<ActionId, Command>>;

export function keyCommands(options: {
  switchMode: (mode: 'Search' | 'Actions') => void;
  create: () => void; canCreate: boolean;
  edit: () => void; debug: () => void; help: () => void;
  close: () => void; card: boolean;
  status: () => void;
  dismiss: () => void; dismissible: boolean;
  move: (step: number) => void; count: number;
  choose: (how: 'promote' | 'peek' | 'alongside') => void; alongside: boolean;
}): KeyCommands {
  const command = (run: () => void, enabled = true) => ({ run, canRun: () => enabled });
  const o = options;
  return {
    'palette.actions': command(() => o.switchMode('Actions')),
    'palette.search': command(() => o.switchMode('Search')),
    'create.open': command(o.create, o.canCreate),
    'keys.edit': command(o.edit),
    'keys.help': command(o.help),
    'keys.debug': command(o.debug),
    'status.open': command(o.status),
    'card.close': command(o.close, o.card),
    'layer.dismiss': command(o.dismiss, o.dismissible),
    'result.prev': command(() => o.move(-1), o.count > 1),
    'result.next': command(() => o.move(1), o.count > 1),
    'result.open': command(() => o.choose('promote'), o.count > 0),
    'result.peek': command(() => o.choose('peek'), o.count > 0),
    'result.alongside': command(() => o.choose('alongside'), o.alongside),
  };
}
