import { loroEngine, type TextStreamDocument } from '@activity-logger/text-stream';
import type { CanvasItem } from '@activity-logger/core/layout';
import { textDiff } from '../prosemirror-text-stream';

export type Range = { startUtf16: number; endUtf16: number };
export type TextEdit = ReturnType<typeof textDiff>;
type Listener = (update: Uint8Array) => void;

// Each editor owns its selection and undo history. Broadcast only Loro updates,
// never replace a mounted editor with a fresh snapshot.
export class Draft {

  readonly listeners = new Set<Listener>();
  focus?: () => void;
  constructor(public source: CanvasItem, readonly changed: (before: CanvasItem, edits?: TextEdit[]) => void,
    public revision = 0, private snapshot?: Uint8Array) {}

  save() { return { source: this.source, revision: this.revision, snapshot: this.snapshot }; }

  open() {
    if (!this.snapshot) {
      const seed = loroEngine.create();
      try {
        seed.replace(0, 0, this.source.body);
        for (const span of this.source.spans ?? []) seed.promote(span);
        this.snapshot = seed.exportSnapshot();
      } finally { seed.dispose(); }
    }
    return loroEngine.create(this.snapshot);
  }

  publish(stream: TextStreamDocument, bytes: Uint8Array, sender?: Listener, edits?: TextEdit[]) {
    const before = this.source;
    const { plainText, spans } = stream.project();
    this.source = { ...before, body: plainText, spans };
    this.snapshot = stream.exportSnapshot();
    for (const receive of this.listeners) if (receive !== sender) receive(bytes);
    this.revision++;
    this.changed(before, edits);
  }

  edit(action: (stream: TextStreamDocument) => void) {
    const stream = this.open();
    try {
      const version = stream.version();
      action(stream);
      this.publish(stream, stream.exportUpdate(version));
    } finally { stream.dispose(); }
  }

  setText(text: string) {
    if (text === this.source.body) return;
    const { start, end, insert } = textDiff(this.source.body, text);
    this.edit(stream => stream.replace(start, end, insert));
  }
}
