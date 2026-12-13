import type { Range } from './draft';
import {
  deserializeContainerClipboard, serializeContainerClipboard, type ContainerClipboard,
} from '@activity-logger/core/containers';

export type CanvasPastePayload = ContainerClipboard;
export type CanvasPasteTarget =
  | { kind: 'collapsed'; entityId: string }
  | { kind: 'center' | 'peek'; entityId: string; selection?: Range }
  | { kind: 'input'; entityId: string; input: string };

export interface FocusedInputPasteContract {
  /** Mark the input with data-canvas-input. Return true to replace the default attachment. */
  onFocusedInputPaste?: (target: Extract<CanvasPasteTarget, { kind: 'input' }>, payload: CanvasPastePayload) => boolean;
}

export type PlainCopy = Extract<CanvasPastePayload, { kind: 'plain' }>;
export function encodeClipboard(entityId: string, snapshot: PlainCopy, masked: boolean) {
  const plain = serializeContainerClipboard(snapshot, masked);
  const live = serializeContainerClipboard({ kind: 'live', entityId, isSecret: snapshot.isSecret }, masked);
  return live && plain ? JSON.stringify({ live, plain }) : null;
}

export function decodeClipboard(raw: string, shift: boolean, masked: boolean) {
  try {
    const record = JSON.parse(raw);
    const plain = deserializeContainerClipboard(record.plain, masked);
    const live = deserializeContainerClipboard(record.live, masked);
    if (plain?.kind !== 'plain' || live?.kind !== 'live') return null;
    return shift ? plain : live;
  } catch { return null; }
}

export const containerMime = 'application/x-activity-container';

const protectedPrefix = '[Activity Logger private copy] ';
export function internalClipboard(data: DataTransfer) {
  return data.types.includes(containerMime) || data.getData('text/plain').startsWith(protectedPrefix);
}

// Chrome strips custom formats from paste-as-plain-text. Keep a tab-local
// fallback only until the next copy/cut, clipboard mismatch or privacy change.
export class SpatialClipboard {
  private active?: { raw: string; text: string };
  private writing = false;
  private shift = false;

  clear = () => {
    if (!this.writing) this.active = undefined;
  };

  reset() {
    if (this.active) {
      this.clear();
      void navigator.clipboard?.writeText('').catch(() => {});
    }
  }

  write(raw: string | null, event?: ClipboardEvent) {
    const snapshot = raw && decodeClipboard(raw, true, false);
    if (!snapshot || snapshot.kind !== 'plain') return;
    const copy = (e: ClipboardEvent) => {
      if (!e.clipboardData) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.clipboardData.setData(containerMime, raw);
      const text = snapshot.isSecret || snapshot.markers.some(m => m.isSecret)
        ? protectedPrefix + crypto.randomUUID() : snapshot.plainText;
      e.clipboardData.setData('text/plain', text);
      this.active = { raw, text };
    };
    if (event) return copy(event);
    this.writing = true;
    document.addEventListener('copy', copy, { once: true, capture: true });
    try { document.execCommand('copy'); }
    finally {
      document.removeEventListener('copy', copy, true);
      this.writing = false;
    }
  }

  keydown = (e: KeyboardEvent) => {
    this.shift = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && e.shiftKey;
  };

  read(data: DataTransfer, masked: boolean) {
    const raw = data.getData(containerMime);
    const active = this.active;
    if (raw) {
      if (raw !== active?.raw) this.clear();
      return decodeClipboard(raw, this.shift, masked);
    }
    if (!active || !this.shift || data.getData('text/plain') !== active.text) {
      this.clear();
      return null;
    }
    return decodeClipboard(active.raw, this.shift, masked);
  }
}
