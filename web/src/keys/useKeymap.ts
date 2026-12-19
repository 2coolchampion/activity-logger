import { useLayoutEffect, useState } from 'react';
import {
  eventChord, prefixTimeoutMs, type KeyContext,
  type KeyOptions, type KeyPrefix, type KeymapConfig,
} from '@activity-logger/core/workspace';
import type { KeyCommands, Overlay } from '../commands/actions';
import { mac } from './shortcut';
import { editing, eventContext, keyOptions, recordTrace, resolveWorkspaceKey, type Trace } from './context';
import './keys.css';

export function useKeymap(base: KeyContext, overlay: Overlay, config: KeymapConfig,
  commands: KeyCommands, partition?: string) {
  const [prefix, setPrefix] = useState<KeyPrefix | null>(null);
  const [frozen, freeze] = useState<KeyContext>();
  const [events, log] = useState<Trace[]>();
  const [editorFocused, setEditor] = useState(false);
  const context = { ...base, editorFocused };
  const stamp = JSON.stringify(context);
  useLayoutEffect(() => {
    freeze(undefined);
    log(undefined);
    setPrefix(null);
  }, [partition, base.masked]);
  useLayoutEffect(() => { setPrefix(null); }, [stamp, config, overlay]);
  useLayoutEffect(() => {
    if (!prefix) return;
    const timer = setTimeout(() => setPrefix(null), Math.max(0, prefixTimeoutMs - (performance.now() - prefix.startedAt)));
    return () => clearTimeout(timer);
  }, [prefix]);
  useLayoutEffect(() => {
    const focus = () => setEditor(editing(document.activeElement));
    const blur = () => { setPrefix(null); freeze(undefined); };
    const pointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.which-key'))) blur();
    };
    focus();
    window.addEventListener('pointerdown', pointer);
    window.addEventListener('focusin', focus);
    window.addEventListener('focusout', focus);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('pointerdown', pointer);
      window.removeEventListener('focusin', focus);
      window.removeEventListener('focusout', focus);
      window.removeEventListener('blur', blur);
    };
  }, []);
  function options(snapshot: KeyContext, query: boolean): KeyOptions {
    return keyOptions(snapshot, overlay, config, commands, mac() ? 'mac' : 'other', query, prefix, !!frozen);
  }
  function hide() { freeze(undefined); setPrefix(null); }
  useLayoutEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (base.demoActive || base.inspectorActive) return;
      if (event.target instanceof Element && event.target.closest('.inline-editor textarea')) return;
      if (event.isComposing || event.defaultPrevented) return;
      if (event.keyCode === 229 && !(event.altKey && /^Key[A-Z]$/.test(event.code) && !editing(event.target))) return;
      if (!eventChord(event, mac() ? 'mac' : 'other')) {
        if (event.key === 'Dead' || event.getModifierState('AltGraph')) setPrefix(null);
        return;
      }
      const snapshot = eventContext(base, event);
      const result = resolveWorkspaceKey(event, options(snapshot.context, snapshot.query), overlay);
      const dismiss = result.action === 'layer.dismiss';
      if (dismiss && !prefix && !frozen && !commands['layer.dismiss']?.canRun()) {
        result.action = null;
        result.consumed = false;
      }
      if (events) log(recordTrace(events, event, snapshot.context, result));
      setPrefix(result.prefix);
      if (!result.consumed) return;
      event.preventDefault();
      event.stopPropagation();
      if (result.action) {
        freeze(undefined);
        if (dismiss && (prefix || frozen)) return;
        commands[result.action]?.run();
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
  return {
    context, events, toggleDebug: () => log(old => old ? undefined : []),
    help: (snapshot: KeyContext) => freeze(snapshot), hide,
    hints: !base.masked && (frozen || prefix) ? options(frozen ?? context, true) : undefined,
  };
}
