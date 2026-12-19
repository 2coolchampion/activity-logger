import { contextKeys, lookupAction, possibleContext, type ActionId, type KeyContext } from './catalog.ts';
import { defaultKeymapConfig, type KeyBinding } from './contracts.ts';
import { parseWhen, evaluateWhen } from './when.ts';
const modifierOrder = ['Mod', 'Ctrl', 'Meta', 'Alt', 'Shift'] as const;
type Modifier = (typeof modifierOrder)[number];
export type Platform = 'mac' | 'other';
const namedKeys = [
  'ArrowUp',
  'ArrowDown',
  'ArrowRight',
  'ArrowLeft',
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'Insert',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
  'Plus',
  ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
];
export type Chord = { modifiers: Modifier[]; key: string };

function invalid(): never {
  throw new SyntaxError('Invalid shortcut.');
}
export function parseChord(stroke: string): Chord {
  if (typeof stroke !== 'string' || stroke.length > 48) invalid();
  const parts = stroke.split('+');
  const raw = parts.pop()!;
  const mods = new Set<Modifier>();
  for (const part of parts) {
    const mod = modifierOrder.find((m) => m.toLowerCase() === part.toLowerCase());
    if (!mod || mods.has(mod)) invalid();
    mods.add(mod);
  }
  if (mods.has('Mod') && (mods.has('Ctrl') || mods.has('Meta'))) invalid();
  let key = namedKeys.find((k) => k.toLowerCase() === raw.toLowerCase());
  if (!key) {
    if (!/^[^\p{C}\s]$/u.test(raw)) invalid();
    key = /^[a-z]$/i.test(raw) ? (mods.size ? raw.toUpperCase() : raw.toLowerCase()) : raw;
  }
  if (key === 'Plus') mods.delete('Shift');
  if (key === '?' || (key === '/' && mods.has('Shift'))) {
    mods.delete('Shift');
    key = '?';
  }
  return { key, modifiers: modifierOrder.filter((m) => mods.has(m)) };
}

export function normalizeChord(stroke: string): string {
  const { modifiers, key } = parseChord(stroke);
  return [...modifiers, key].join('+');
}
export function expandChord(stroke: string, platform: Platform): string {
  return normalizeChord(stroke).replace(/^Mod\+/, platform === 'mac' ? 'Meta+' : 'Ctrl+');
}
export function parseSequence(keys: readonly string[]): string[] {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 2) invalid();
  return Array.from(keys, normalizeChord);
}

// Browser tabs, windows, address bar, system recovery, editing and dev tools.
// Mod+K and Mod+/ are the application's explicit palette shortcuts.
export function isReservedChord(stroke: string): boolean {
  const { modifiers, key } = parseChord(stroke);
  const command = modifiers.some((m) => m === 'Mod' || m === 'Meta' || m === 'Ctrl');
  if (['Escape', 'Tab', 'F1', 'F5', 'F6', 'F11', 'F12'].includes(key)) return true;
  if (modifiers.includes('Alt') && ['F4', 'ArrowLeft', 'ArrowRight', 'Home', 'Space'].includes(key))
    return true;
  if ((modifiers.includes('Meta') || modifiers.includes('Mod')) && ['Space', 'H', 'M', ','].includes(key))
    return true;
  if (!command) return false;
  if (['Delete', 'PageUp', 'PageDown', 'Space', '[', ']', '+', 'Plus', '=', '-', ','].includes(key))
    return true;
  if (modifiers.includes('Shift') && ['I', 'J', 'C', 'P', 'Delete'].includes(key)) return true;
  if (modifiers.includes('Alt') && ['I', 'J', 'C'].includes(key)) return true;
  return /^[0-9ABCDFHJLNOPQRSTUVWXYZ]$/.test(key);
}

export function sequencesConflict(a: readonly string[], b: readonly string[]) {
  return a[0] === b[0] && (a.length === 1 || b.length === 1 || a[1] === b[1]);
}

export interface KeyEvent {
  code?: string;
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  timeStamp?: number;
  getModifierState?: (name: string) => boolean;
}

export function eventChord(event: KeyEvent, platform: Platform = 'other'): string | null {
  if (event.defaultPrevented || event.isComposing) return null;
  // Some Mac layouts also report Option as AltGraph. Preserve real AltGr input elsewhere.
  const optionLetter = event.altKey && /^Key[A-Z]$/.test(event.code ?? '');
  if (event.getModifierState?.('AltGraph') && !(platform === 'mac' && optionLetter && !event.ctrlKey))
    return null;
  // macOS Option can report a dead key or a composed glyph instead of the letter.
  const key = optionLetter && (event.key === 'Dead' || !/^[a-z]$/i.test(event.key))
    ? event.code!.slice(3)
    : event.key;
  if (!key || (key !== '+' && key.includes('+'))) return null;
  const name = key === ' ' ? 'Space' : key === '+' ? 'Plus' : key;
  try {
    return normalizeChord(
      [
        event.ctrlKey && 'Ctrl',
        event.metaKey && 'Meta',
        event.altKey && 'Alt',
        event.shiftKey && 'Shift',
        name,
      ]
        .filter(Boolean)
        .join('+'),
    );
  } catch {
    return null;
  }
}

export const prefixTimeoutMs = 900;
export interface KeyPrefix {
  stroke: string;
  startedAt: number;
  context: string;
}
export interface KeyOptions {
  context: KeyContext;
  platform?: Platform;
  /** Use only a verified map. Omit to use shipped defaults. */
  bindings?: readonly KeyBinding[];
  prefix?: KeyPrefix | null;
  canRun?: (id: ActionId) => boolean;
  recorderActive?: boolean;
  /** The active training gate may allow exactly one action, or none. */
  trainingAction?: ActionId | null;
  /** If present, only the top layer's actions and permanent dismissal can run. */
  overlayActions?: readonly ActionId[];
}
export interface BlockedCandidate {
  action: ActionId;
  reason: 'guard' | 'when' | 'disabled' | 'editor' | 'training' | 'overlay' | 'repeat' | 'ambiguous';
}
export interface KeyResolution {
  action: ActionId | null;
  consumed: boolean;
  blocked: BlockedCandidate[];
  prefix: KeyPrefix | null;
}
const dismiss: KeyBinding = { id: 'layer.dismiss', action: 'layer.dismiss', keys: ['Escape'], when: '' };
function contextStamp(options: KeyOptions) {
  const { context, platform = 'other', trainingAction, overlayActions } = options;
  return JSON.stringify([
    contextKeys.boolean.map((k) => context[k]),
    context.paletteMode,
    platform,
    trainingAction === undefined ? 'off' : trainingAction,
    overlayActions,
  ]);
}
// Only command chords and palette navigation may override native editing.
// This predicate is shared with the truth-table verifier.
export function allowsEditor(action: ActionId, strokes: readonly string[]) {
  return strokes.every((stroke) => {
    const { key, modifiers } = parseChord(stroke);
    return (
      modifiers.some((m) => m === 'Mod' || m === 'Ctrl' || m === 'Meta') ||
      (action.startsWith('result.') && ['Enter', 'ArrowUp', 'ArrowDown'].includes(key))
    );
  });
}

function candidates(options: KeyOptions, stroke?: string, repeat = false) {
  const { context, platform = 'other', prefix, trainingAction, overlayActions, canRun } = options;
  const blocked: BlockedCandidate[] = [];
  type Candidate = { binding: KeyBinding; keys: string[]; action: ActionId };
  const enabled: Candidate[] = [];
  if (options.recorderActive || (prefix && prefix.context !== contextStamp(options)))
    return { enabled, blocked };
  for (const binding of [...(options.bindings ?? defaultKeymapConfig.bindings), dismiss]) {
    const entry = lookupAction(binding.action);
    if (!entry || (entry.reserved && binding !== dismiss)) continue;
    const action = entry.id;
    let keys: string[];
    let reason: BlockedCandidate['reason'] | undefined;
    try {
      keys = parseSequence(binding.keys).map((k) => expandChord(k, platform));
      if (prefix && (keys.length !== 2 || prefix.stroke !== keys[0])) continue;
      if (stroke && keys[prefix ? 1 : 0] !== stroke) continue;
      if (repeat && (prefix || keys.length > 1 || !['result.prev', 'result.next'].includes(action)))
        reason = 'repeat';
      else if (binding !== dismiss) {
        if (keys.some(isReservedChord)) continue;
        if (trainingAction !== undefined && trainingAction !== action) reason = 'training';
        else if (overlayActions && !overlayActions.includes(action)) reason = 'overlay';
        else if (!possibleContext(context) || !evaluateWhen(parseWhen(entry.guard), context))
          reason = 'guard';
        else if (!evaluateWhen(parseWhen(binding.when), context)) reason = 'when';
        else if (context.editorFocused && !allowsEditor(action, keys)) reason = 'editor';
        else if (canRun && !canRun(action)) reason = 'disabled';
      }
    } catch {
      continue;
    }
    if (reason) blocked.push({ action, reason });
    else enabled.push({ binding, keys, action });
  }
  const unique = enabled.filter((c) => {
    if (!enabled.some((other) => other !== c && sequencesConflict(c.keys, other.keys))) return true;
    blocked.push({ action: c.action, reason: 'ambiguous' });
    return false;
  });
  return { enabled: unique, blocked };
}

export function availableBindings(options: KeyOptions): KeyBinding[] {
  return candidates(options)
    .enabled.filter((c) => c.binding !== dismiss || options.canRun?.(c.action) !== false)
    .map(({ binding }) => ({ ...binding, keys: [...binding.keys] }));
}

// The UI owns focus and timers. Drop the prefix on blur and clear the hint
// after prefixTimeoutMs. Event timestamps also fence delayed continuations.
export function resolveKey(event: KeyEvent, options: KeyOptions): KeyResolution {
  const result: KeyResolution = { action: null, prefix: null, blocked: [], consumed: false };
  const stroke = eventChord(event, options.platform);
  if (!stroke || options.recorderActive) return result;
  const now = event.timeStamp ?? performance.now();
  const prefix = options.prefix;
  if (
    stroke === 'Escape' ||
    (prefix && (now - prefix.startedAt >= prefixTimeoutMs || prefix.context !== contextStamp(options)))
  ) {
    options = { ...options, prefix: null };
  }
  const { enabled, blocked } = candidates(options, stroke, event.repeat);
  result.blocked = blocked;
  const match = enabled[0];
  if (!match) return result;
  result.consumed = true;
  if (!options.prefix && match.keys.length === 2)
    result.prefix = { stroke, context: contextStamp(options), startedAt: now };
  else result.action = match.action;
  return result;
}
