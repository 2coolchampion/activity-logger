import { Icon } from '../Icon';
import { componentRef } from '../learn/registry';
import { useEffect, useRef, type PointerEvent } from 'react';
import type { GoalMember } from '@activity-logger/core/workspace';
import CandySticker from '../candy/CandySticker';
import { SourceSticker } from '../library/Candy';
import type { Library } from '../library/LibraryGate';
import { badge, type Summary } from './goalNavigation';
import { move, type Point } from './geometry';

type Props = {
  row: Summary; library: Library; member: GoalMember; selected: boolean; writable: boolean;
  peek: () => void; drill: () => void; nudge: (point: Point) => void;
  start: (e: PointerEvent, type: 'move' | 'link') => void;
  remove: () => void; connect: () => void;
};

export function GoalNode({ row, library, member, selected, writable, peek, drill, nudge, start, remove, connect }: Props) {
  const timer = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const { x, y } = member.props;
  const goal = row.kind === 'goal';
  return <article ref={componentRef('goal.node', selected ? 'selected' : 'idle')} className="goal-node squircle-xl" aria-label={row.title} data-member={row.entityId}
    data-selected={selected} style={{ left: x, top: y }}>
    <button className="node-open" aria-pressed={selected} aria-label={'Peek ' + row.title} onClick={event => {
      clearTimeout(timer.current);
      if (!goal || !event.detail) peek();
      else if (event.detail === 1) timer.current = window.setTimeout(peek, 280);
    }} onDoubleClick={() => { if (goal) { clearTimeout(timer.current); drill(); } }}>
      {row.kind === 'source' ? <SourceSticker library={library} item={library.byId.get(row.entityId)!} masked={false} />
        : goal ? <CandySticker traits={[row.record.icon]} />
          : <span aria-hidden="true">{row.kind === 'condition' ? <Icon name="condition" size={21} /> : '¶'}</span>}
      <strong title={row.title}>{row.title}</strong>
    </button>
    <div className="node-actions">
      <small>{badge(row)}</small>
      {goal && <button onClick={drill} aria-label={'Drill into ' + row.title}>Drill</button>}
      {writable && <>
        <button aria-label={'Move ' + row.title} title="Drag or use arrow keys" className="icon-button node-move"
          onPointerDown={e => start(e, 'move')} onKeyDown={e => {
            const step = e.shiftKey ? 40 : 8;
            const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
            const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
            if (dx || dy) { e.preventDefault(); nudge(move(member.props, dx, dy)); }
          }}><Icon name="grip" /></button>
        <button className="icon-button" aria-label={'Remove ' + row.title} title="Remove from Workflow" onClick={remove}><Icon name="close" /></button>
        <button className="node-output" title="Connect to…" aria-label={'Connect to… from ' + row.title}
          onPointerDown={e => start(e, 'link')} onClick={e => { if (!e.detail) connect(); }}><Icon name="forward" size={14} /></button>
      </>}
    </div>
  </article>;
}
