import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { ActionId, FeatureLesson, LessonExpectation } from '@activity-logger/core/workspace';
import type { Workflow } from '../goals/useWorkflow';
import type { DocumentKind } from '../goals/writes';
import type { CanvasState } from '../canvas/navigation';
import type { Overlay } from '../commands/actions';
import { createEngine } from './engine';
import { useLayer } from './Inspector';
import { lessons } from './seeds';

type View = {
  flow: Workflow;
  canvas: CanvasState;
  peek?: string;
  overlay: Overlay;
  help: boolean;
  debug: boolean;
  online: boolean;
};
type Progress = { index: number; note?: string; goal?: string; condition?: string; nested?: string };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// No journal text or bearer material. Only this tab and this authorization
// partition can offer a continuation, after rechecking the saved references.
function restore(key: string | undefined, row: FeatureLesson, flow: Workflow): Progress {
  try {
    const p = JSON.parse((key && sessionStorage.getItem(key)) || 'null') as Progress | null;
    if (
      p &&
      Number.isInteger(p.index) &&
      row.steps[p.index] &&
      (
        [
          ['note', 'source'],
          ['goal', 'goal'],
          ['condition', 'condition'],
          ['nested', 'goal'],
        ] as const
      ).every(([field, kind]) => !p[field] || (uuid.test(p[field]) && flow.rows.get(p[field])?.kind === kind))
    ) {
      return { index: p.index, note: p.note, goal: p.goal, condition: p.condition, nested: p.nested };
    }
  } catch {
    /* Volatile sessions can still complete a walkthrough. */
  }
  return { index: 0 };
}

// The live adapter observes confirmations. It has no write or submit method.
export function liveRun(row: FeatureLesson, progress: Progress, key?: string) {
  if (!lessons.includes(row) || row.kind !== 'onboarding') throw Error('Unknown live walkthrough');
  let evidence: LessonExpectation | undefined;
  const run = createEngine(row, 'active', { kind: 'onboarding', execute: () => evidence, reset() {} });
  run.start(progress.index);
  const step = () => row.steps[run.read().index];
  function confirm(action: ActionId, result: LessonExpectation) {
    const token = run.read();
    if (token.phase !== 'awaitingInput' || step().action !== action || run.signal.aborted) return;
    evidence = result;
    run.input(token, action);
    evidence = undefined;
    progress.index = run.read().index;
    if (!key) return;
    try {
      if (run.read().phase === 'complete') sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(progress));
    } catch {
      /* The acknowledged work is still saved. */
    }
  }
  function created(id: string, kind?: DocumentKind) {
    if (step().action === 'note.save' && !kind) progress.note = id;
    if (step().action === 'goal.save' && kind === '#goal') progress.goal = id;
    if (step().action === 'condition.add' && kind === '#condition') progress.condition = id;
  }
  function observe({ flow, canvas, peek, overlay, help, debug, online }: View) {
    if (!online || flow.busy) return;
    const { note, goal, condition } = progress;
    const current = flow.goal?.entityId;
    const source = note ? flow.rows.get(note) : undefined;
    switch (step().action) {
      case 'status.open':
        if (overlay === 'Status') confirm('status.open', 'status.opened');
        break;
      case 'palette.search':
        if (overlay === 'Search') confirm('palette.search', 'palette.opened');
        break;
      case 'palette.actions':
        if (overlay === 'Actions') confirm('palette.actions', 'palette.opened');
        break;
      case 'note.save':
        if (source?.kind === 'source' && source.card.traits[0] === 'text' && canvas.activeId === note)
          confirm('note.save', 'note.saved');
        break;
      case 'result.alongside':
        if (canvas.focusIds.length === 2 && note && canvas.focusIds.includes(note))
          confirm('result.alongside', 'result.alongside');
        break;
      case 'card.activate':
        if (canvas.activeId === canvas.focusIds[0]) confirm('card.activate', 'card.active');
        break;
      case 'card.close':
        if (canvas.focusIds.length === 1) confirm('card.close', 'card.closed');
        break;
      case 'result.peek':
        if (note && peek === note && canvas.query) confirm('result.peek', 'peek.opened');
        break;
      case 'layer.dismiss':
        if (step().target === 'peek.panel' && !peek) confirm('layer.dismiss', 'peek.closed');
        if (step().target === 'canvas' && !canvas.query) confirm('layer.dismiss', 'query.cleared');
        break;
      case 'result.open':
        if (note && canvas.activeId === note && !peek && !canvas.query && !overlay)
          confirm('result.open', 'result.opened');
        break;
      case 'keys.help':
        if (help) confirm('keys.help', 'keys.opened');
        break;
      case 'keys.edit':
        if (overlay === 'Keyboard Shortcuts') confirm('keys.edit', 'keys.editor.opened');
        break;
      case 'keys.debug':
        if (debug) confirm('keys.debug', 'keys.debugger.opened');
        break;
      case 'goal.save':
        if (goal && current === goal) confirm('goal.save', 'goal.saved');
        break;
      case 'goal.attach':
        if (!goal || current !== goal) return;
        if (condition) {
          progress.nested = [...flow.memberIds].find((id) => flow.rows.get(id)?.kind === 'goal');
          if (progress.nested) confirm('goal.attach', 'member.added');
        } else if (note && flow.memberIds.has(note)) confirm('goal.attach', 'member.added');
        break;
      case 'condition.add':
        if (goal === current && condition && flow.memberIds.has(condition))
          confirm('condition.add', 'condition.added');
        break;
      case 'connector.save':
        if (
          goal === current &&
          flow.graph.links.some((l) => l.source_id === condition && l.target_id === note && l.props.label)
        )
          confirm('connector.save', 'connector.saved');
        break;
      case 'goal.open':
        if (progress.nested && current === progress.nested) confirm('goal.open', 'goal.opened');
        break;
      case 'goal.back':
        if (progress.nested ? current === goal : !current) confirm('goal.back', 'goal.closed');
        break;
    }
  }
  return { run, step, row, created, observe, confirm };
}
type Live = ReturnType<typeof liveRun>;
export function useOnboarding(partition?: string) {
  const [live, set] = useState<Live>();
  const [scope, save] = useState<{ partition: string; key: string }>();
  useLayoutEffect(() => {
    if (!partition || !crypto.subtle) return;
    let current = true;
    void crypto.subtle.digest('SHA-256', new TextEncoder().encode(partition)).then((bytes) => {
      if (current) save({ partition, key: 'onboarding.v1.' + Array.from(new Uint8Array(bytes)).join('.') });
    });
    return () => {
      current = false;
    };
  }, [partition]);
  useLayoutEffect(() => () => live?.run.dispose(), [live]);
  function start(row: FeatureLesson, flow: Workflow) {
    const key = scope && scope.partition === partition ? scope.key + '.' + row.slug : undefined;
    const p = restore(key, row, flow);
    if (
      p.goal &&
      [
        'goal.attach',
        'condition.add',
        'connector.save',
        'goal.open',
        'goal.back',
        'status.inspect',
        'lesson.watch',
      ].includes(row.steps[p.index].action)
    )
      flow.enter(p.goal);
    set(liveRun(row, p, key));
  }
  return { live, start, stop: () => set(undefined) };
}
export function Banner({ live, view, stop }: { live: Live; view: View; stop: () => void }) {
  const layer = useLayer();
  const frame = useSyncExternalStore(live.run.subscribe, live.run.read);
  useLayoutEffect(() => {
    if (frame.phase === 'cancelled' || frame.phase === 'failed') stop();
    else if (frame.phase !== 'complete') live.observe(view);
  });
  const done = frame.phase === 'complete';
  return createPortal(
    <aside className="live-guide" aria-live="polite">
      <div>
        <strong>Changes will be saved</strong> · {frame.index + 1} / {live.row.steps.length}
        <p>
          {done
            ? 'Walkthrough complete. Your work is saved.'
            : !view.online
              ? 'Waiting for online access…'
              : live.step().prompt}
        </p>
      </div>
      <button onClick={stop}>{done ? 'Finish' : 'Stop onboarding'}</button>
    </aside>,
    layer,
  );
}
