import type { FeatureLesson, LessonStep, LessonExpectation } from '@activity-logger/core/workspace';

type Phase =
  | 'idle'
  | 'preparing'
  | 'prompting'
  | 'awaitingInput'
  | 'verifying'
  | 'next'
  | 'retrieval'
  | 'rewind'
  | 'complete'
  | 'cancelled';
export type Frame = {
  runId: number;
  stepId: number;
  index: number;
  phase: Phase;
  retrieval: boolean;
  paused: boolean;
};
type Adapter = {
  kind: 'demo' | 'onboarding';
  execute: (step: LessonStep) => LessonExpectation | undefined;
  reset: () => void;
};
type Clock = (fn: () => void, ms: number) => () => void;
const clock: Clock = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};
let serial = 0;
export function reduce(
  frame: Frame,
  phase: Phase,
  changes: Partial<Pick<Frame, 'index' | 'paused' | 'retrieval'>> = {},
): Frame {
  return { ...frame, phase, stepId: frame.stepId + 1, ...changes };
}
export function createEngine(
  row: FeatureLesson,
  mode: FeatureLesson['defaultMode'],
  adapter: Adapter,
  schedule = clock,
) {
  const passive = mode === 'passive';
  if (
    row.kind !== adapter.kind ||
    row.steps.length > 40 ||
    !row.steps.length ||
    (passive && row.kind === 'onboarding')
  )
    throw Error('Invalid lesson');
  const repeat = !passive && row.kind === 'demo' && row.steps.every((s) => s.input === 'key');
  let frame: Frame = { runId: ++serial, stepId: 0, index: 0, phase: 'idle', retrieval: false, paused: false };
  const listeners = new Set<() => void>();
  let clear: () => void = () => {};
  const lifetime = new AbortController();
  const ended = () => lifetime.signal.aborted || frame.phase === 'cancelled' || frame.phase === 'complete';
  function transition(phase: Phase, patch?: Parameters<typeof reduce>[2]) {
    clear();
    frame = reduce(frame, phase, patch);
    listeners.forEach((notify) => notify());
  }
  function finish(cancelled = false) {
    if (ended()) return;
    if (row.kind === 'demo') {
      transition('rewind');
      adapter.reset();
    }
    transition(cancelled ? 'cancelled' : 'complete');
  }
  function timer(fn: () => void, ms: number) {
    const token = frame;
    clear = schedule(() => {
      if (frame === token && !ended()) fn();
    }, ms);
  }
  function prompt(index: number) {
    transition('prompting', { index, paused: false });
    transition('awaitingInput');
    if (passive) timer(() => input(frame, row.steps[index].action), 3000);
  }
  function advance() {
    if (frame.index + 1 < row.steps.length) prompt(frame.index + 1);
    else if (repeat && !frame.retrieval) {
      transition('retrieval', { retrieval: true });
      adapter.reset();
      prompt(0);
    } else finish();
  }
  function input(token: Frame, action: string) {
    const step = row.steps[frame.index];
    if (
      ended() ||
      frame.runId !== token.runId ||
      frame.stepId !== token.stepId ||
      frame.phase !== 'awaitingInput' ||
      frame.paused ||
      step.action !== action
    )
      return;
    transition('verifying');
    try {
      if (adapter.execute(step) !== step.expect) return finish(true);
      transition('next');
      if (passive || (!repeat && row.kind === 'demo')) timer(advance, passive ? 1800 : 1200);
      else advance();
    } catch {
      finish(true);
    }
  }
  return {
    read: () => frame,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signal: lifetime.signal,
    start(index = 0) {
      if (!ended() && frame.phase === 'idle' && row.steps[index]) {
        transition('preparing');
        prompt(index);
      }
    },
    input,
    pause() {
      if (!ended() && !frame.paused) transition(frame.phase, { paused: true });
    },
    resume() {
      if (!ended() && frame.paused) {
        if (frame.phase === 'next') advance();
        else prompt(frame.index);
      }
    },
    replay() {
      if (!ended() && row.kind === 'demo') {
        adapter.reset();
        prompt(0);
      }
    },
    skip() {
      if (!ended() && passive) {
        if (frame.paused) this.resume();
        else if (frame.phase === 'next') advance();
        else input(frame, row.steps[frame.index].action);
      }
    },
    cancel: () => finish(true),
    dispose() {
      if (lifetime.signal.aborted) return;
      clear();
      lifetime.abort();
      listeners.clear();
    },
  };
}
