export const mac = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');

const symbols: Record<string, string> = {
  Mod: '⌘', Meta: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Enter: '↵',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Backspace: '⌫', Tab: '⇥',
};
const order = ['Ctrl', 'Alt', 'Shift', 'Mod', 'Meta'];

// Format only at the display boundary. The recorder and resolver use canonical strokes.
export function formatShortcut(binding: string, apple = mac()) {
  return binding.split(' ').map(stroke => {
    const parts = stroke.split('+');
    const key = parts.pop()!;
    if (apple) parts.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return [...parts, key].map(part => {
      if (part === 'Escape') return 'Esc';
      if (apple) return symbols[part] ?? part;
      return part === 'Mod' ? 'Ctrl' : part;
    }).join(apple ? '' : '+');
  }).join(' ');
}
