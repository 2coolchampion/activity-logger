import type { FeatureLesson, KeymapConfig } from '@activity-logger/core/workspace';

// This is the entire capability surface of a rehearsal. No client, session,
// history, media loader, provider, persistence or live command callbacks.
export function rehearsal(lesson: FeatureLesson, config: KeymapConfig) {
  if (lesson.kind !== 'demo' || lesson.fixture === 'live') throw Error('Expected a synthetic fixture');
  return { lesson, config: structuredClone(config) };
}
export type Rehearsal = ReturnType<typeof rehearsal>;

// Keep the actual React state (including workflow cameras, drafts, slot order,
// theme and Peek stack) mounted under showModal. Restore browser-owned state
// only on an authorized return. Never rehydrate any journal data.
export function snapshot(root: HTMLElement) {
  const focus = document.activeElement;
  const selection = document.getSelection();
  const range =
    selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : undefined;
  const field = focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement ? focus : null;
  const start = field?.selectionStart,
    end = field?.selectionEnd;
  const scroll = [
    ...root.querySelectorAll<HTMLElement>(
      '.canvas-stage,.card-scroll,.peek,.workspace-dialog,.palette-body,[role=listbox],.workflow-surface',
    ),
  ].map((el) => ({ el, x: el.scrollLeft, y: el.scrollTop }));
  return () => {
    if (!root.isConnected) return;
    if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true });
    if (field?.isConnected && start != null && end != null) field.setSelectionRange(start, end);
    if (selection && range?.commonAncestorContainer.isConnected) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    for (const { el, x, y } of scroll) if (el.isConnected) el.scrollTo(x, y);
  };
}
