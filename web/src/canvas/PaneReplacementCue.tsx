import type { PanelProps } from './ActivePanelIndicator';
import type { CanvasState } from './navigation';

export function replacementTarget({ focusIds, activeId }: CanvasState, candidate?: string) {
  if (focusIds.length !== 2 || !candidate || focusIds.includes(candidate)) return null;
  return activeId;
}

// Keep the decoration mounted for the reverse transition. It never takes focus.
export function PaneReplacementCue({ visible }: { visible: boolean; panel?: PanelProps }) {
  return <span aria-hidden="true" className="replacement-cue" data-visible={visible} />;
}
