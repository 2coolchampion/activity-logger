export interface CanvasState {
  focusIds: string[];
  activeId: string | null;
}
export const initialState: CanvasState = { focusIds: [], activeId: null };
export type Action = { type: 'activate' | 'promote' | 'alongside' | 'close'; id: string };

export function navigate(state: CanvasState, { type, id }: Action): CanvasState {
  const { focusIds, activeId } = state;
  if (type === 'close') {
    const ids = focusIds.filter(slot => slot !== id);
    return { focusIds: ids, activeId: activeId === id ? ids[0] ?? null : activeId };
  }
  if (type === 'activate' && activeId === id) return state;
  if (focusIds.includes(id)) return { focusIds, activeId: id };
  if (type === 'activate' || (type === 'alongside' && focusIds.length === 2)) return state;
  const ids = type === 'alongside' || !focusIds.length
    ? [...focusIds, id] : focusIds.map(slot => slot === activeId ? id : slot);
  return { focusIds: ids, activeId: id };
}

export function dismissShortcuts(palette: boolean, depth: number, activeId: string | null,
  close: () => void, pop: () => void, clear: () => void) {
  const options = { ignoreInputs: true, requireReset: true };
  const all = { ...options, enabled: !palette && depth > 0,
    meta: { name: 'Close all peeks', description: 'Return to the canvas' } };
  return [
    { hotkey: 'Escape' as const, callback: depth ? pop : close, options: {
      ...options, enabled: !palette && (depth > 0 || !!activeId),
      meta: { name: 'Close', description: 'Dismiss the palette, top peek or active card' },
    } },
    { hotkey: 'Shift+Escape' as const, callback: clear, options: all },
    { hotkey: 'Alt+Shift+W' as const, callback: clear, options: all },
  ];
}
