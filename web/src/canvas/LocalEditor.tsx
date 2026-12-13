import { useLayoutEffect, useRef, useState } from 'react';
import { bindStream, type InlineWidget } from '../prosemirror-text-stream';
import type { Draft, Range } from './draft';

const selections = new WeakMap<HTMLElement, () => Range>();
export function editorSelection(element: HTMLElement) {
  const editor = element.closest<HTMLElement>('.ProseMirror');
  return editor ? selections.get(editor)?.() : undefined;
}

const editorFocus = new WeakMap<HTMLElement, () => void>();
export function restoreControl(element: HTMLElement) {
  const focus = editorFocus.get(element);
  if (focus) focus();
  else element.focus({ preventScroll: true });
}

export function LocalEditor({ draft, onPromote, center, widgets }: {
  draft: Draft; onPromote?: (range: Range) => void; center: boolean; widgets: InlineWidget[];
}) {
  const binding = useRef<ReturnType<typeof bindStream> | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const selected = useRef<Range>({ startUtf16: 0, endUtf16: 0 });
  const [hint, setHint] = useState(false);
  useLayoutEffect(() => {
    const stream = draft.open();
    const editor = bindStream(host.current!, stream, (bytes, edits) => draft.publish(stream, bytes, editor.receive, edits),
      ({ anchor, head }) => {
        selected.current = { startUtf16: Math.min(anchor, head), endUtf16: Math.max(anchor, head) };
      });
    const element = host.current!.querySelector<HTMLElement>('.ProseMirror')!;
    binding.current = editor;
    selections.set(element, () => selected.current);
    editorFocus.set(element, editor.focus);
    draft.listeners.add(editor.receive);
    if (center) draft.focus = editor.focus;
    return () => {
      binding.current = null;
      selections.delete(element);
      editorFocus.delete(element);
      draft.listeners.delete(editor.receive);
      if (draft.focus === editor.focus) delete draft.focus;
      editor.destroy();
    };
  }, [draft, center]);
  useLayoutEffect(() => { binding.current?.setWidgets(widgets); }, [draft, widgets]);
  return <>
    <div className="canvas-editor" ref={host} />
    {onPromote && <div className="span-tools">
      <button onMouseDown={e => e.preventDefault()} onClick={() => {
        const range = selected.current;
        setHint(range.startUtf16 === range.endUtf16);
        if (range.startUtf16 !== range.endUtf16) onPromote(range);
      }}>Promote Span</button>
      {hint && <small> Select text in the editor first.</small>}
    </div>}
  </>;
}

export function FrameCounter({ pinned }: { pinned?: string }) {
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (input.current) input.current.value = pinned ?? '';
  }, [pinned]);
  const [frames, setFrames] = useState(0);
  return <>
    <div className="frames">
      <button aria-label="Previous frame" disabled={!frames} onClick={() => setFrames(frames - 1)}>−</button>
      <output>{frames}</output>
      <button aria-label="Next frame" onClick={() => setFrames(frames + 1)}>+</button>
    </div>
    <input ref={input} aria-label="Pinned entity input" data-testid="mini-app-paste-input"
      data-canvas-input="pin" placeholder="Paste an entity to pin" />
  </>;
}
