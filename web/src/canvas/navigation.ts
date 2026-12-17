import type { LayoutMode } from '@activity-logger/core/layout';

export interface CanvasState {
  focusIds: string[];
  query: string;
  mode: LayoutMode;
}
export const initialState: CanvasState = { focusIds: [], mode: 'focus', query: '' };
type Action = { type: 'remote'; ids: string[] } | { type: 'privacy'; allowed: string[] } | { type: 'query'; value: string } | { type: 'toggle' | 'escape' } |
  { type: 'promote' | 'close'; id: string };

export function navigate(state: CanvasState, action: Action): CanvasState {
  switch (action.type) {
    case 'remote': return { ...initialState, focusIds: action.ids.slice(0, 2) };
    case 'privacy': {
      const retained = state.focusIds.filter(id => action.allowed.includes(id));
      return { ...initialState, focusIds: retained.length ? retained : action.allowed.slice(0, 1) };
    }
    case 'query': {
      const results = state.mode === 'compact-list' ? 'compact-list' : 'search-cluster';
      return { ...state, query: action.value, mode: action.value ? results : 'focus' };
    }
    case 'toggle':
      return { ...state, mode: state.mode === 'compact-list' ? (state.query ? 'search-cluster' : 'focus') : 'compact-list' };
    case 'escape':
      return { ...state, mode: 'focus', query: '' };
    case 'close':
      return { ...state, focusIds: state.focusIds.filter(id => id !== action.id) };
    case 'promote':
      return { mode: 'focus', query: '', focusIds: state.focusIds.includes(action.id)
        ? state.focusIds : [...state.focusIds, action.id].slice(-2) };
  }
}
