import type { CanvasItem, LayoutMode } from '@activity-logger/core/layout';

export const narrowExclusions = ['map'];
export const edges = ['route', 'light', 'counter', 'kit'].map(to => ({ from: 'field', to }));
export function sampleJournal(now: number): CanvasItem[] {
  const entries = [
    ['field', 'Field journal', 'journal', 'The first ferry leaves at dawn. Meet at JuniperQuay before the tide turns.\n\nBring the wide lens and a fresh roll of film.'],
    ['route', 'North coast route', 'project', 'Walk the headland trail from the lighthouse to the old salt pans.'],
    ['light', 'Light study', 'journal', 'The morning light falls across the east wall for twenty minutes.'],
    ['counter', 'Frame counter', 'tool', 'Count exposures on the current roll.'],
    ['kit', 'Camera kit', 'project', 'Check the seals on the film back and pack a spare battery.'],
    ['private', 'AmberVault', 'secret', 'CobaltOrchid'],
    ['map', 'Contour lines', 'reference', 'Mark a path through the dunes before crossing the inlet.'],
    ['tide', 'Tide table', 'reference', 'Slack water follows high tide.'],
    ['print', 'Contact sheets', 'project', 'Circle the frames to print at full size.'],
    ['sound', 'Harbor sounds', 'journal', 'A gull, a bell and the idle of a diesel engine.'],
    ['paper', 'Paper stock', 'reference', 'Try a matte finish for softer shadows.'],
    ['dark', 'Darkroom', 'project', 'Reserve an enlarger for Wednesday.'],
    ['fog', 'Fog bank', 'journal', 'By noon the horizon had disappeared.'],
    ['lens', 'Lens notes', 'reference', 'Pack the 35 mm for the boardwalk.'],
    ['sky', 'Blue hour', 'journal', 'Street lamps switched on one by one.'],
    ['show', 'Exhibition', 'project', 'Select six photographs for the gallery wall.'],
    ['wind', 'Wind rose', 'reference', 'The prevailing wind comes from the west.'],
    ['book', 'Photo book', 'project', 'Pair each portrait with an empty landscape.'],
  ];
  return entries.map(([entityId, title, trait, body], i) => {
    const start = body.indexOf('JuniperQuay');
    return {
      entityId, title, body, traits: [trait], pinned: i === 0,
      updatedAtMs: now - (i < 3 ? 0 : i < 8 ? 2 : 12) * 86400000 - i,
      isSecret: entityId === 'private',
      spans: start < 0 ? [] : [{
        startUtf16: start, endUtf16: start + 11, startUnicode: start, endUnicode: start + 11,
        spanId: 'meeting', label: '#secret', isSecret: true,
      }],
      ...(entityId === 'counter'
        ? { kind: 'mini-app', aspectRatio: 4 / 3, minWidth: 248, minHeight: 186 }
        : { kind: 'note' }),
    };
  });
}

export interface CanvasState {
  focusIds: string[];
  query: string;
  mode: LayoutMode;
}
export const initialState: CanvasState = { focusIds: ['field'], mode: 'focus', query: '' };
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
