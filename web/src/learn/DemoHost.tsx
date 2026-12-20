import { ActivePanelIndicator } from '../canvas/ActivePanelIndicator';
import { replacementTarget } from '../canvas/PaneReplacementCue';
import { PaletteTabs } from '../commands/PaletteTabs';
import { PaletteCloseControl } from '../commands/PaletteCloseControl';
import { Icon } from '../Icon';
import { Component, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  availableBindings,
  eventChord,
  lookupAction,
  resolveKey,
  type FeatureLesson,
  type KeyPrefix,
  type LessonStep,
} from '@activity-logger/core/workspace';
import { mac, formatShortcut } from '../keys/shortcut';
import { CardClose } from '../canvas/CardClose';
import { Keycaps } from '../keys/WhichKey';
import { snapshot, type Rehearsal } from '../workspace/runtime';
import { componentRef, resolveTarget, mounted } from './registry';
import { inspectionBox } from './Inspector';
import { createEngine, type LessonOutcome } from './engine';
import { practice, keyContext, sampleGoal, type Scene } from './sandbox';
import { browserVoice, tutor } from './speech';

type Props = {
  runtime: Rehearsal;
  mode: FeatureLesson['defaultMode'];
  exit: (outcome: LessonOutcome) => void;
  canRestore: () => boolean;
};
export class DemoBoundary extends Component<{ children: ReactNode; cancel: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.cancel();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function DemoHost({ runtime, mode, exit, canRestore }: Props) {
  const row = runtime.lesson;
  const [{ run, adapter, voice, plan }] = useState(() => {
    const adapter = practice(row);
    const preview = practice(row);
    const plan = row.steps.map((step) => {
      const available = availableBindings({
        bindings: runtime.config.bindings,
        platform: mac() ? 'mac' : 'other',
        context: keyContext(preview.read()),
      });
      const keys = available.find((b) => b.action === step.action)?.keys;
      preview.execute(step);
      return step.input === 'key' ? keys : undefined;
    });
    return { run: createEngine(row, mode, adapter), adapter, voice: tutor(browserVoice()), plan };
  });
  const frame = useSyncExternalStore(run.subscribe, run.read);
  const { index, phase, paused, retrieval } = frame;
  const step = row.steps[index];
  const passive = mode === 'passive';
  const scene = adapter.read();
  const options = {
    bindings: runtime.config.bindings,
    platform: mac() ? ('mac' as const) : ('other' as const),
    context: keyContext(scene),
    trainingAction: lookupAction(step.action)?.id,
  };
  const keys = plan[index];
  const exiting = phase === 'complete' || phase === 'cancelled' || phase === 'failed';
  const controls = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [rect, move] = useState<ReturnType<typeof inspectionBox>>();
  const [missing, report] = useState('');
  const [narrate, toggle] = useState(false);
  const [silent, fallback] = useState(false);

  useLayoutEffect(() => {
    const el = dialog.current!;
    const restore = snapshot(document.body);
    // React unmounts failed children before componentDidCatch. Check live
    // authorization here so errors and normal exits share the same rewind.
    function cleanup() {
      try {
        run.dispose();
        el.close();
      } finally {
        if (canRestore()) restore();
      }
    }
    try {
      el.showModal();
      run.start();
      return cleanup;
    } catch (error) {
      cleanup();
      throw error;
    }
  }, []);
  useLayoutEffect(() => {
    if (exiting) {
      if (phase === 'failed') return exit(phase);
      move(undefined);
      const animation = controls.current?.getAnimations().find(
        (item) => item instanceof CSSAnimation && item.animationName === 'demo-leave',
      );
      const finish = () => {
        if (!run.signal.aborted) exit(phase);
      };
      if (animation && canRestore()) void animation.finished.then(finish, finish);
      else finish();
      return;
    }
    if (phase !== 'awaitingInput' || paused) {
      move(undefined);
      return;
    }
    const el = dialog.current!;
    const locate = () => mounted(el).find((t) => t.id === step.target && t.actions.includes(step.action));
    function measure() {
      const target = locate();
      if (!target || !target.element.getClientRects().length || (!passive && step.input === 'key' && !keys)) {
        report(!target ? 'Target unavailable.' : 'Check your shortcut for this context.');
        run.pause();
        return;
      }
      if (!retrieval) move(inspectionBox(target.element));
    }
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(el.querySelector('.practice-workspace')!, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [frame]);
  useLayoutEffect(() => {
    let prefix: KeyPrefix | null = null;
    function key(e: KeyboardEvent) {
      const escape = e.key === 'Escape';
      if (
        !escape &&
        (e.key === 'Tab' ||
          (e.target instanceof Element &&
            e.target.closest('.demo-controls') &&
            ['Enter', ' '].includes(e.key)))
      )
        return;
      if (!escape && step.input !== 'key' && ['Enter', ' '].includes(e.key)) {
        if (e.target instanceof HTMLButtonElement) return;
        if (
          e.isTrusted &&
          !passive &&
          !e.repeat &&
          e.target instanceof HTMLInputElement &&
          resolveTarget([e.target])?.id === step.target
        ) {
          e.preventDefault();
          e.stopImmediatePropagation();
          run.input(frame, step.action);
          return;
        }
      }
      // resolveKey rejects defaultPrevented events. Resolve before swallowing
      // the native stroke so neither the live keymap nor the browser sees it.
      const eligible = e.isTrusted && !e.repeat && !e.isComposing;
      const result =
        eligible && !passive && step.input === 'key' && eventChord(e, mac() ? 'mac' : 'other')
          ? resolveKey(e, { ...options, prefix })
          : undefined;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!eligible) return;
      if (
        escape &&
        (e.shiftKey || passive || paused || step.input !== 'key' || step.action !== 'layer.dismiss')
      )
        return run.cancel();
      if (!result) return;
      prefix = result.prefix;
      if (result.action) run.input(frame, result.action);
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [frame]);
  return (
    <dialog
      ref={dialog}
      className="demo-host"
      aria-label={row.title}
      data-phase={retrieval ? 'retrieval' : phase}
      onCancel={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
      onDragOver={(e) => e.preventDefault()}
      onCopy={(e) => e.preventDefault()}
      onCut={(e) => e.preventDefault()}
    >
      <div
        className="practice-workspace"
        key={String(retrieval)}
        onClickCapture={(e) => {
          e.preventDefault();
          if (passive || !e.isTrusted || step.input === 'key') return;
          const target = resolveTarget(e.nativeEvent.composedPath());
          if (
            target?.actions.includes(step.action) &&
            target === mounted(e.currentTarget).find((t) => t.id === step.target)
          )
            run.input(frame, step.action);
        }}
      >
        <Fixture step={step} scene={scene} passive={passive} />
      </div>
      {!retrieval && rect && (
        <>
          <div className="inspection-box" style={rect} />
          {passive && (
            <svg
              className="ghost-cursor"
              width="30"
              height="36"
              aria-hidden="true"
              style={{
                transform:
                  'translate(' + (rect.left + rect.width / 2) + 'px,' + (rect.top + rect.height / 2) + 'px)',
              }}
            >
              <path d="M2 2L26 20L15 21L10 32Z" fill="var(--text-primary)" stroke="var(--bg-elevated)" strokeWidth="2" />
            </svg>
          )}
        </>
      )}
      <aside
        ref={controls}
        className="demo-controls"
        data-quiet={retrieval && !missing}
        data-exiting={exiting}
        inert={exiting}
      >
        {!retrieval && (
          <div aria-live="polite">
            <small>
              {passive ? 'Watch' : 'Practice'} · {index + 1} / {row.steps.length} · {row.title}
            </small>
            <p>{step.prompt}</p>
            {step.input === 'key' && (
              <div className="practice-keys">
                {plan.map(
                  (sequence, i) =>
                    sequence && (
                      <span key={i} aria-current={i === index ? 'step' : undefined}>
                        <Keycaps keys={sequence} />
                      </span>
                    ),
                )}
              </div>
            )}
          </div>
        )}
        {missing && (
          <span role="alert">
            {missing}{' '}
            <button
              onClick={() => {
                report('');
                run.resume();
              }}
            >
              Retry
            </button>
          </span>
        )}
        <div className="actions">
          {passive && (
            <>
              <button onClick={() => (paused ? run.resume() : run.pause())}>
                {paused ? 'Resume' : 'Pause'}
              </button>
              <button onClick={() => run.replay()}>Replay</button>
              <button onClick={() => run.skip()}>Skip</button>
              <button
                aria-pressed={narrate}
                onClick={() => {
                  toggle(!narrate);
                  run.narrate(narrate ? undefined : voice, fallback);
                }}
              >
                Voice tutor
              </button>
              {narrate && silent && <small>Voice unavailable · follow the text</small>}
            </>
          )}
          <button onClick={run.cancel}>{passive ? 'Exit' : 'Stop'}</button>
          {!passive && !retrieval && <small>{formatShortcut('Shift+Escape')} to stop</small>}
        </div>
      </aside>
    </dialog>
  );
}

// Watch and Practice share a synthetic scene. Only registered controls accept input.
function Fixture({ scene: s, step, passive }: { scene: Scene; step: LessonStep; passive: boolean }) {
  const { canvas, palette, peek } = s;
  const searching = palette === 'search';
  const result =
    step.action === 'result.alongside' ? 'Open alongside' : step.action === 'result.peek' ? 'Peek' : 'Open';
  const field = step.action === 'create.fill' || step.action === 'goal.fill';
  const menu: Partial<Record<string, string>> = {
    'keys.help': 'Keybinding Help (which-key)',
    'keys.edit': 'Keyboard Shortcuts',
    'keys.debug': 'Context & Key Debugger',
    'lessons.open': 'Feature List / Changelog',
    'inspector.open': 'Inspect UI Element / Contextual Help',
    'icon.edit': 'Project · Lock Memory Icon',
  };
  const rows =
    step.action === 'query.fill' && !canvas.query
      ? ['Itinerary', 'Lake map']
      : ['Čamac na jezeru', 'Boat checklist'];
  return (
    <>
      <button className="palette-trigger" ref={componentRef('palette.trigger')}>
        <Icon name="search" />
        <span>{canvas.query || 'Search or run an action'}</span>
      </button>
      <div className="fixture-stage">
        {searching && canvas.focusIds.length === 2 && (
          <div className="fixture-pair">
            {canvas.focusIds.map(name => (
              <div key={name} className="squircle-lg">
                {name}
                <ActivePanelIndicator isActive={canvas.activeId === name} paneCount={canvas.focusIds.length}
                  replacing={replacementTarget(canvas, rows[s.selection]) === name} />
              </div>
            ))}
          </div>
        )}
        {searching || palette === 'actions' ? (
          <section className="fixture-panel workspace-dialog">
            <PaletteCloseControl back={false} close={() => {}} />
            <div className="palette-head">
              <PaletteTabs label="Palette mode" options={['Search', 'Actions']}
                selected={searching ? 'Search' : 'Actions'}
                buttonRef={name => name === 'Actions' && step.action === 'palette.actions'
                  ? componentRef('palette.actions') : undefined} />
            </div>
            {searching ? (
              <>
                <input
                  aria-label="Search canvas"
                  role="combobox"
                  aria-expanded="true"
                  readOnly
                  ref={componentRef('palette.search')}
                  value={canvas.query}
                  placeholder="Search notes, #traits or visual facets"
                />
                <div role="listbox" ref={componentRef('search.results')}>
                  {rows.map((name, i) => (
                    <div role="option" key={name} aria-selected={s.selection === i}>
                      <div className="option-text">
                        {name}
                        <small>{!canvas.query ? '#text' : !i ? '#voice · Related' : '#voice'}</small>
                      </div>
                      <button ref={s.selection === i ? componentRef('search.result') : undefined}>
                        {result}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p>Quick Create　 ·　 Keyboard Shortcuts　 ·　 Create Goal</p>
            )}
          </section>
        ) : peek ? (
          <section className="fixture-panel" data-show-close={passive && step.target === 'peek.panel'}>
            <CardClose panel title="Peek" targetRef={componentRef('peek.panel')} close={() => {}} />
            <header>
              <h2>Peek · {rows[s.selection]}</h2>
            </header>
            <p>Jutros smo iznajmili čamac.</p>
          </section>
        ) : field ? (
          <section className="fixture-panel">
            <CardClose panel title="dialog" close={() => {}} />
            <header><h2>Quick Create</h2></header>
            <p>{step.action === 'goal.fill' ? 'Goal title' : 'Source text'}</p>
            <input
              readOnly
              ref={componentRef(step.action === 'goal.fill' ? 'goal.dialog' : 'quick.create')}
              aria-label={step.action === 'goal.fill' ? 'Goal title' : 'Source text'}
              value={s.field}
            />
          </section>
        ) : s.depth ? (
          <section className="fixture-panel">
            <header>
              <h2>{s.depth === 1 ? sampleGoal : 'Packing list'}</h2>
              <button ref={step.action === 'goal.back' ? componentRef('goal.canvas') : undefined}>
                <Icon name="back" /> Back
              </button>
            </header>
            {s.depth === 1 && (
              <>
                <div className="fixture-nodes">
                  {s.members.map((m) => (
                    <strong key={m}>{m}</strong>
                  ))}
                </div>
                {step.action === 'goal.attach' && (
                  <button ref={componentRef('goal.canvas')}>Add to Workflow · Pack a jacket</button>
                )}
                {step.action === 'goal.open' && (
                  <button ref={componentRef('goal.node')}>Drill into Packing list</button>
                )}
                {step.action === 'connector.save' && (
                  <button ref={componentRef('goal.connector')}>
                    {s.connector || 'Connect to… → Pack a jacket'}
                  </button>
                )}
              </>
            )}
          </section>
        ) : Object.hasOwn(menu, step.action) ? (
          <section className="fixture-panel">
            <small>Actions</small>
            <button ref={componentRef(lookupComponent(step))}>{menu[step.action]}</button>
          </section>
        ) : canvas.query ? (
          <button className="fixture-panel" ref={componentRef('canvas')}>
            #voice · {rows[0]}
          </button>
        ) : (
          <div className="fixture-nodes">
            {canvas.focusIds.map((name, i) => (
              <section
                key={name}
                className="fixture-panel center"
                data-show-close={passive && i === 0 && step.target === 'canvas.close'}
              >
                {/* The workspace captures trusted clicks and routes them to the lesson engine. */}
                <CardClose title={name} close={() => {}} />
                <div className="card-scroll">
                  <button ref={i === 0 ? componentRef('canvas.card') : undefined}>{name}</button>
                  <p>Saturday · Walk to the lake</p>
                </div>
              </section>
            ))}
          </div>
        )}
        {s.panel && (
          <p className="fixture-feedback" role="status">
            {s.panel}
          </p>
        )}
      </div>
      <div className="status-corner">
        <button className="status-pill" aria-label="Connection status" ref={componentRef('status.pill')}>
          <span className="dot" data-state="ok" />
        </button>
      </div>
    </>
  );
}
function lookupComponent(step: LessonStep) {
  switch (step.action) {
    case 'keys.edit':
    case 'keys.debug':
      return step.action === 'keys.edit' ? 'keys.editor' : 'keys.debugger';
    case 'keys.help':
      return 'keys.help';
    case 'icon.edit':
      return 'memory.icon';
    case 'lessons.open':
      return 'learn.list';
    default:
      return 'learn.inspector';
  }
}
