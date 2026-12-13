import { Schema, Slice, type Node } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { baseKeymap } from 'prosemirror-commands';
import { keymap } from 'prosemirror-keymap';
import type { TextDelta, TextStreamDocument } from '@activity-logger/text-stream';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: {
      content: 'text*', group: 'block', toDOM: () => ['p', 0],
      parseDOM: [{ tag: 'p' }],
    },
    text: { group: 'inline' },
  },
});

export function fromText(text: string) {
  return schema.node('doc', null, text.split('\n').map(line =>
    schema.node('paragraph', null, line ? schema.text(line) : undefined)));
}

export function toText(doc: Node) {
  return doc.textBetween(0, doc.content.size, '\n');
}

// Paragraphs cost two structural tokens in PM and one separator in the stream.
export function pmPosToUtf16(doc: Node, pos: number) {
  const resolved = doc.resolve(pos);
  if (!resolved.depth) return Math.max(0, pos - resolved.index(0) - 1);
  return pos - resolved.index(0) - 1;
}

export function utf16ToPmPos(doc: Node, offset: number) {
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError('Invalid offset');
  for (let i = 0, remaining = offset; i < doc.childCount; i++) {
    const size = doc.child(i).content.size;
    if (remaining <= size) return offset + i + 1;
    remaining -= size + 1;
  }
  throw new RangeError('Offset beyond document');
}

type Selection = { anchor: number; head: number };
function selection(state: EditorState): Selection {
  return {
    anchor: pmPosToUtf16(state.doc, state.selection.anchor),
    head: pmPosToUtf16(state.doc, state.selection.head),
  };
}

// Prefer the transaction's position when repeated characters make a diff ambiguous.
export function textDiff(before: string, after: string, preferred = before.length) {
  let start = 0, end = before.length, limit = after.length;
  while (start < preferred && start < end && before[start] === after[start]) start++;
  const insidePair = (s: string, i: number) => /[\uDC00-\uDFFF]/.test(s.charAt(i));
  if (insidePair(before, start)) start--;
  while (end > start && limit > start && before[end - 1] === after[limit - 1]) {
    end--;
    limit--;
  }
  if (insidePair(before, end)) { end++; limit++; }
  while (start < end && start < limit && before[start] === after[start]) start++;
  if (insidePair(before, start)) start--;
  return { start, end, insert: after.slice(start, limit) };
}

function transactionEdits(tr: Transaction) {
  return tr.steps.flatMap((step, i) => {
    const before = tr.docs[i];
    const after = tr.docs[i + 1] ?? tr.doc;
    const original = toText(before), result = toText(after);
    const replacements: ReturnType<typeof textDiff>[] = [];
    // Step maps expose the replaced range and its exact inserted content
    // in the next document, including paragraph splits and joins.
    step.getMap().forEach((from, to, newFrom, newTo) => {
      const start = pmPosToUtf16(before, from), end = pmPosToUtf16(before, to);
      const insert = result.slice(pmPosToUtf16(after, newFrom), pmPosToUtf16(after, newTo));
      replacements.push({ start, end, insert });
    });
    // Apply disjoint ranges right to left in the step's original coordinates.
    replacements.reverse();
    const mapped = replacements.reduce((text, { start, end, insert }) =>
      text.slice(0, start) + insert + text.slice(end), original);
    // A whole paragraph inserted at a document edge can add a separator
    // outside the mapped range. Limit any fallback diff to this step.
    if (mapped !== result) return [textDiff(original, result, replacements.at(-1)?.start)];
    return replacements.filter(({ start, end, insert }) => original.slice(start, end) !== insert);
  });
}

export function applyStreamTransactions(stream: TextStreamDocument, transactions: Transaction[]) {
  return applyEdits(stream, transactions.flatMap(transactionEdits));
}

function applyEdits(stream: TextStreamDocument, edits: ReturnType<typeof textDiff>[]) {
  const apply = () => {
    for (const { start, end, insert } of edits) stream.replace(start, end, insert);
  };
  if (edits.length > 1 && stream.transact) stream.transact(apply);
  else apply();
  return edits.length > 0;
}

export function mapSelection(range: Selection, delta: TextDelta[]): Selection {
  let { anchor, head } = range;
  let cursor = 0;
  for (const op of delta) {
    if ('retain' in op) cursor += op.retain;
    else if ('delete' in op) {
      const shift = (n: number) => n <= cursor ? n : Math.max(cursor, n - op.delete);
      anchor = shift(anchor);
      head = shift(head);
    } else {
      // Keep boundary insertions outside a selection. A caret follows an insertion.
      const left = Math.min(anchor, head);
      const shift = (n: number) => n > cursor || (n === cursor && n === left) ? n + op.insert.length : n;
      anchor = shift(anchor);
      head = shift(head);
      cursor += op.insert.length;
    }
  }
  return { anchor, head };
}

export type EditorInfo = Selection & { text: string; queued: number };

export type InlineWidget = { id: string; offset: number; label: string; open: () => void };

export function bindStream(host: HTMLElement, stream: TextStreamDocument,
  send: (bytes: Uint8Array, edits?: ReturnType<typeof textDiff>[]) => void, report: (info: EditorInfo) => void) {
  const pending: Uint8Array[] = [];
  const composing: Transaction[] = [];
  let compositionStart: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let decorations = DecorationSet.empty;
  let widgets: InlineWidget[] = [];
  function inline(doc: Node) {
    return widgets.map(({ id, offset, label, open }, index) =>
      Decoration.widget(utf16ToPmPos(doc, Math.min(offset, stream.text.length)), () => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'inline-attachment';
        button.dataset.attachment = id;
        button.dataset.offset = String(offset);
        button.setAttribute('aria-label', label);
        button.onmousedown = event => event.preventDefault();
        button.onclick = open;
        return button;
      }, { side: index - widgets.length, stopEvent: () => true, ignoreSelection: true }));
  }

  function decorate(doc: Node) {
    decorations = DecorationSet.create(doc, [...inline(doc), ...stream.project().spans.map(span =>
      Decoration.inline(utf16ToPmPos(doc, span.startUtf16), utf16ToPmPos(doc, span.endUtf16), {
        class: 'step0-span' + (span.isSecret ? ' step0-span-secret' : ''),
        'data-span-id': span.spanId, 'data-span-secret': String(span.isSecret),
      }))]);
  }
  function info() {
    report({ ...selection(view.state), text: toText(view.state.doc), queued: pending.length });
  }
  function change(action: () => boolean, edits?: ReturnType<typeof textDiff>[]) {
    const version = stream.version();
    if (action()) send(stream.exportUpdate(version), edits);
  }
  function commit(doc: Node, preferred?: number) {
    const text = toText(doc);
    if (text === stream.text) return;
    const { start, end, insert } = textDiff(stream.text, text, preferred);
    change(() => { stream.replace(start, end, insert); return true; }, [{ start, end, insert }]);
  }

  function render({ anchor, head }: Selection) {
    const doc = fromText(stream.text);
    const tr = view.state.tr;
    if (!doc.eq(view.state.doc)) tr.replaceWith(0, view.state.doc.content.size, doc.content);
    tr.setSelection(TextSelection.create(tr.doc, utf16ToPmPos(doc, anchor), utf16ToPmPos(doc, head)));
    decorate(tr.doc);
    view.updateState(view.state.apply(tr));
    info();
  }
  function flush() {
    if (view.composing || compositionStart !== undefined) return;
    let range = selection(view.state);
    for (const update of pending.splice(0)) {
      stream.applyUpdate(update, delta => { range = mapSelection(range, delta); });
    }
    render(range);
  }
  function beginComposition() {
    clearTimeout(timer);
    compositionStart ??= pmPosToUtf16(view.state.doc, view.state.selection.from);
    return false;
  }
  function finishComposition() {
    // Let PM's DOM observer process the native final input (including cancellation).
    if (view.composing) { timer = setTimeout(finishComposition, 16); return; }
    const transactions = composing.splice(0);
    if (transactions.some(tr => tr.steps.length > 1)) {
      if (stream.text !== toText(view.state.doc)) {
        const edits = transactions.flatMap(transactionEdits);
        change(() => applyEdits(stream, edits), edits);
      }
    } else {
      commit(view.state.doc, compositionStart);
    }
    compositionStart = undefined;
    flush();
  }
  function history(redo: boolean) {
    if (view.composing || compositionStart !== undefined) return false;
    const before = stream.text;
    change(() => redo ? stream.redo() : stream.undo());
    const { start, end, insert } = textDiff(before, stream.text);
    render(mapSelection(selection(view.state), [{ retain: start }, { delete: end - start }, { insert }]));
    return true;
  }
  const undo = () => history(false);
  const redo = () => history(true);
  const doc = fromText(stream.text);
  decorate(doc);
  const view: EditorView = new EditorView(host, {
    state: EditorState.create({ doc, plugins: [
      keymap({ 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo }), keymap(baseKeymap),
    ] }),
    attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Stream A' },
    decorations: () => decorations,
    clipboardTextParser: text => Slice.maxOpen(fromText(text.replace(/\r\n?/g, '\n')).content),
    handleDOMEvents: {
      compositionstart: beginComposition,
      compositionupdate: beginComposition,
      compositionend() {
        clearTimeout(timer);
        timer = setTimeout(finishComposition, 0);
        return false;
      },
    },
    dispatchTransaction(tr) {
      const state = view.state.apply(tr);
      if (tr.docChanged) {
        if (compositionStart !== undefined || view.composing) {
          composing.push(tr);
          decorations = decorations.map(tr.mapping, state.doc);
        } else {
          const edits = transactionEdits(tr);
          change(() => applyEdits(stream, edits), edits);
          decorate(state.doc);
        }
      }
      view.updateState(state);
      info();
    },
  });
  info();
  return {
    undo, redo,
    setWidgets(next: InlineWidget[]) {
      if (!widgets.length && !next.length) return;
      widgets = next;
      if (view.composing || compositionStart !== undefined) return;
      decorate(view.state.doc);
      view.updateState(view.state);
    },
    focus: () => view.focus(),
    receive(bytes: Uint8Array) {
      pending.push(bytes);
      if (view.composing || compositionStart !== undefined) info();
      else flush();
    },
    promote(isSecret: boolean) {
      if (view.composing || compositionStart !== undefined) return;
      const { anchor, head } = selection(view.state);
      if (anchor === head) return;
      change(() => {
        stream.promote({ spanId: crypto.randomUUID(), isSecret,
          startUtf16: Math.min(anchor, head), endUtf16: Math.max(anchor, head) });
        return true;
      });
      render({ anchor, head });
    },
    destroy() {
      clearTimeout(timer);
      view.destroy();
      stream.dispose();
    },
  };
}
