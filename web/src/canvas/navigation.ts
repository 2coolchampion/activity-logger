export interface CanvasState {
  focusIds: string[];
  activeId: string | null;
  query: string;
  mode: 'focus' | 'search-cluster';
}
export const initialState: CanvasState = { focusIds: [], activeId: null, mode: 'focus', query: '' };
export type Action = { type: 'restrict'; allowed: string[] } |
  { type: 'query'; value: string } | { type: 'escape' } |
  { type: 'activate' | 'promote' | 'alongside' | 'close'; id: string };

export function escapeLayer(state: CanvasState, overlay: boolean, depth: number) {
  if (overlay) return 'overlay';
  if (depth) return 'peek';
  if (state.mode === 'focus' && state.activeId) return 'center';
  return state.query ? 'query' : null;
}

export function navigate(state: CanvasState, action: Action): CanvasState {
  const { focusIds, activeId } = state;
  switch (action.type) {
    case 'restrict':
    case 'close': {
      const ids = 'id' in action ? focusIds.filter(id => id !== action.id)
        : focusIds.filter(id => action.allowed.includes(id));
      return { ...state, focusIds: ids,
        activeId: activeId && ids.includes(activeId) ? activeId : ids[0] ?? null };
    }
    case 'query':
      return { ...state, query: action.value, mode: action.value ? 'search-cluster' : 'focus' };
    case 'escape':
      return { ...state, mode: 'focus', query: '' };
    case 'activate':
      return activeId !== action.id && focusIds.includes(action.id) ? { ...state, activeId: action.id } : state;
    case 'alongside':
    case 'promote': {
      const id = action.id;
      if (focusIds.includes(id)) return { ...initialState, focusIds, activeId: id };
      if (action.type === 'alongside' && focusIds.length === 2) return state;
      const ids = action.type === 'alongside' || !focusIds.length
        ? [...focusIds, id] : focusIds.map(slot => slot === activeId ? id : slot);
      return { ...initialState, focusIds: ids, activeId: id };
    }
  }
}
