import type { CanvasState } from './navigation';

export function replacementTarget({ focusIds, activeId }: CanvasState, candidate?: string) {
  if (focusIds.length !== 2 || !candidate || focusIds.includes(candidate)) return null;
  return activeId;
}

export function previewHover(change: (id?: string) => void) {
  let current: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  function clear() {
    cancel();
    current = undefined;
    change();
  }
  return {
    enter(id: string) {
      cancel();
      current = id;
      change(id);
    },
    leave(id: string) {
      if (id !== current) return;
      cancel();
      timer = setTimeout(clear, 500);
    },
    clear,
    cancel,
  };
}

export function PaneReplacementCue({ visible }: { visible: boolean }) {
  return (
    <span aria-hidden="true" className="replacement-cue" data-visible={visible}>
      Click to <span className="replace-word">replace</span>
    </span>
  );
}
