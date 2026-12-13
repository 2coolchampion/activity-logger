import { useEffect, useState } from 'react';
import { internalClipboard, SpatialClipboard, type CanvasPasteTarget, type FocusedInputPasteContract } from './clipboard';
import { editorSelection } from './LocalEditor';
import type { HybridStore } from './hybrid-store';

function destination(el: HTMLElement): CanvasPasteTarget | undefined {
  const root = el.closest<HTMLElement>('[data-paste-target]');
  const entityId = root?.dataset.peekEntity ?? root?.dataset.entity;
  if (!entityId) return;
  const input = el.closest<HTMLElement>('[data-canvas-input]')?.dataset.canvasInput;
  if (input) return { kind: 'input', entityId, input };
  if (el.matches('input, textarea')) return;
  const kind = root?.dataset.pasteTarget;
  if (kind === 'collapsed') return { kind, entityId };
  if (kind === 'center' || kind === 'peek') return { kind, entityId, selection: editorSelection(el) };
}

export function useSpatialClipboard(store: HybridStore, hooks: FocusedInputPasteContract) {
  const [clipboard] = useState(() => new SpatialClipboard());
  const [error, setError] = useState('');
  useEffect(() => {
    function copy(e: ClipboardEvent) {
      clipboard.clear();
      const element = document.activeElement;
      if (!(element instanceof HTMLElement) || element.isContentEditable ||
          element.matches('input, textarea') || !document.getSelection()?.isCollapsed) return;
      const id = element.closest<HTMLElement>('[data-copy-entity]')?.dataset.copyEntity;
      if (id) clipboard.write(store.copy(id), e);
    }
    function paste(e: ClipboardEvent) {
      if (!e.clipboardData) return;
      const internal = internalClipboard(e.clipboardData);
      if (internal) {
        e.preventDefault();
        e.stopPropagation();
        if (store.masked) return;
      }
      // Chrome can dispatch paste at the editor that still owns the selection
      // after focus moves to a card. Only fall back when no control has focus.
      const focused = document.activeElement;
      const element = focused && focused !== document.body ? focused : e.target;
      if (!(element instanceof HTMLElement)) return;
      const target = destination(element);
      if (!target) return;
      const payload = clipboard.read(e.clipboardData, store.masked);
      if (!payload) return;
      e.preventDefault();
      e.stopPropagation();
      if (store.masked) return;
      if (target.kind === 'input' && hooks.onFocusedInputPaste?.(target, payload)) return;
      const result = store.paste(target, payload);
      setError(result.ok ? '' : result.code);
    }
    window.addEventListener('keydown', clipboard.keydown, true);
    window.addEventListener('copy', copy, true);
    window.addEventListener('cut', clipboard.clear, true);
    window.addEventListener('paste', paste, true);
    return () => {
      window.removeEventListener('keydown', clipboard.keydown, true);
      window.removeEventListener('copy', copy, true);
      window.removeEventListener('cut', clipboard.clear, true);
      window.removeEventListener('paste', paste, true);
    };
  }, [store, clipboard, hooks.onFocusedInputPaste]);
  return {
    error, copy: (id: string) => clipboard.write(store.copy(id)),
    reset: () => { clipboard.reset(); setError(''); },
  };
}
