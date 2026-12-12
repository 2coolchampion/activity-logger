import { useLayoutEffect, useRef, useState } from 'react';
import { loroEngine } from '@activity-logger/text-stream';
import type { CanvasItem } from '@activity-logger/core/layout';
import { bindStream } from '../prosemirror-text-stream';

export interface Draft {
  source: CanvasItem;
  snapshot?: Uint8Array;
  focus?: () => void;
}

// A draft lives only for the lifetime of this disposable workspace. Updating
// the stream never dispatches a navigation event or schedules a React render.
export function LocalEditor({ draft }: { draft: Draft }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!draft.snapshot) {
      // Seed before binding so Undo cannot remove a pre-existing secret mark.
      const seed = loroEngine.create();
      try {
        seed.replace(0, 0, draft.source.body);
        for (const span of draft.source.spans ?? []) seed.promote(span);
        draft.snapshot = seed.exportSnapshot();
      } finally { seed.dispose(); }
    }
    const stream = loroEngine.create(draft.snapshot);
    const editor = bindStream(host.current!, stream, () => {
      const { plainText, spans } = stream.project();
      draft.source = { ...draft.source, body: plainText, spans };
    }, () => {});
    draft.focus = editor.focus;
    return () => {
      delete draft.focus;
      draft.snapshot = stream.exportSnapshot();
      editor.destroy();
    };
  }, [draft]);
  return <div className="canvas-editor" ref={host} />;
}

export function FrameCounter() {
  const [frames, setFrames] = useState(0);
  return <div className="frames">
    <button aria-label="Previous frame" disabled={!frames} onClick={() => setFrames(frames - 1)}>−</button>
    <output>{frames}</output>
    <button aria-label="Next frame" onClick={() => setFrames(frames + 1)}>+</button>
  </div>;
}
