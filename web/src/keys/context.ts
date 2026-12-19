import { mac } from './shortcut';
import { defaultContext, eventChord, resolveKey, type KeyContext, type KeyResolution } from '@activity-logger/core/workspace';
import type { ActionId, KeyOptions, KeyPrefix, KeymapConfig, Platform } from '@activity-logger/core/workspace';
import { defaults } from '../workspace/defaults';
import { isPalettePage, type KeyCommands, type Overlay } from '../commands/actions';

export function editing(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable ||
    !!target.closest('input,textarea,select,[role=textbox],[role=combobox],[contenteditable]:not([contenteditable=false])'));
}

export function contextFor(overlay: Overlay, card: boolean, peek: boolean, results: number,
  query: string, online: boolean, masked: boolean, goalGraphOpen = false): KeyContext {
  const paletteMode = overlay === 'Search' || overlay === 'Second note' ? 'search' : overlay === 'Actions' ? 'actions' : 'closed';
  return { ...defaultContext, goalGraphOpen, canvas: !goalGraphOpen, cardFocused: card, peekOpen: peek, paletteOpen: paletteMode !== 'closed',
    paletteMode, hasQuery: !!query, hasResults: paletteMode !== 'closed' && results > 0, online, masked };
}

export function eventContext(base: KeyContext, event: KeyboardEvent) {
  const path = event.composedPath();
  const editorFocused = event.isComposing || path.some(editing) || editing(event.target);
  const query = path.some(el => el instanceof HTMLElement && el.matches('input[aria-controls=command-options]'));
  return { context: { ...base, editorFocused }, query };
}

const switches: ActionId[] = ['palette.search', 'palette.actions'];
const navigation: ActionId[] = ['result.prev', 'result.next', 'result.open', 'result.peek', 'result.alongside'];

export function keyOptions(context: KeyContext, overlay: Overlay, config: KeymapConfig,
  commands: KeyCommands, platform: Platform, query: boolean, prefix: KeyPrefix | null, helpOpen: boolean): KeyOptions {
  const modal = overlay && !context.paletteOpen && overlay !== 'Status';
  // The shipped palette controls are the recovery route to privacy switches.
  // Never evaluate tenant bindings while masked.
  const recovery = context.masked;
  let overlayActions: ActionId[] | undefined;
  if (modal) overlayActions = isPalettePage(overlay) ? switches : [];
  else if (context.paletteOpen) {
    const allowResults = query && (!recovery || context.paletteMode === 'actions');
    overlayActions = allowResults ? [...switches, ...navigation] : switches;
  } else if (recovery || overlay === 'Status') overlayActions = switches;
  return {
    context: recovery ? { ...context, masked: false } : context,
    bindings: recovery ? defaults.bindings : config.bindings,
    platform, prefix, overlayActions,
    canRun: id => !!commands[id]?.canRun() && !(helpOpen && id === 'keys.help'),
  };
}

export function resolveWorkspaceKey(event: Parameters<typeof resolveKey>[0], options: KeyOptions, overlay: Overlay) {
  // The picker borrows Search navigation, but it isn't the root Search tab.
  // Resolve tab switches separately so Search's own guard doesn't block Mod+/.
  if (overlay === 'Second note') {
    const tab = resolveKey(event, {
      ...options, overlayActions: switches,
      context: { ...options.context, paletteOpen: false, paletteMode: 'closed' },
    });
    if (tab.consumed) return tab;
  }
  return resolveKey(event, options);
}

export type Trace = ReturnType<typeof trace>;
export function trace(chord: string, result: KeyResolution) {
  return { chord, action: result.action, blocked: result.blocked.map(({ action, reason }) =>
    ({ action, reason: reason === 'disabled' ? 'canRun' : reason })),
    prefix: !!result.prefix, consumed: result.consumed };
}

export function recordTrace(history: Trace[], event: KeyboardEvent, context: KeyContext, result: KeyResolution) {
  if (context.masked || context.editorFocused || event.isComposing || event.keyCode === 229) return history;
  const chord = eventChord(event, mac() ? 'mac' : 'other');
  if (!chord) return history;
  return [...history.slice(-99), trace(chord, result)];
}
