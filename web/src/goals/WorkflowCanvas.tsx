import { Icon } from '../Icon';
import { componentRef } from '../learn/registry';
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { GoalLinkProps, type GoalMember } from '@activity-logger/core/workspace';
import { Modal } from '../commands/CommandPalette';
import type { Library } from '../library/LibraryGate';
import { GoalNode } from './GoalNode';
import { ConnectorLayer } from './ConnectorLayer';
import { initialCamera, move, world, zoomAt, type Point, type Camera } from './geometry';
import { rename, writeEdge } from './writes';
import type { Workflow } from './useWorkflow';
import './workflow.css';

type Drag = { start: Point; camera: Camera } & (
  { type: 'pan' } | { type: 'move' | 'link'; member: GoalMember }
);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));

function Editor({ flow }: { flow: Workflow }) {
  const dialog = flow.dialog!;
  const close = () => flow.edit(undefined);
  const name = (id: string) => flow.rows.get(id)?.title;
  const [invalid, mark] = useState(false);
  if (dialog.type === 'remove') return <Modal name="Remove from Workflow" close={close}>
    <p>Remove {name(dialog.member.target_id)} and unlink {dialog.links.length} connectors here?
      The Entity and its other Goals will stay intact.</p>
    <button onClick={close}>Cancel</button>
    <button onClick={() => flow.unlink(dialog.member, dialog.links)}>Unlink and remove</button>
  </Modal>;
  const { edge } = dialog;
  return <Modal name={edge.revision ? 'Edit connector' : 'New connector'} close={close}>
    <p className="connector-endpoints">
      <span>{name(edge.source_id)}</span>
      <span className="sr-only">to</span><Icon name="forward" size={16} />
      <span>{name(edge.target_id)}</span>
    </p>
    <form className="library-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const result = GoalLinkProps.safeParse({ v: 1, label: String(fields.get('label')).trim(),
        condition: String(fields.get('condition')).trim() || null });
      if (!result.success) return mark(true);
      void flow.save(api => writeEdge(api, { ...edge, props: result.data }));
    }}>
      <label>Label<input data-initial="" required name="label" defaultValue={edge.props.label} maxLength={100} /></label>
      <label>Condition (optional)<input name="condition" defaultValue={edge.props.condition ?? ''} maxLength={240} /></label>
      {invalid && <p role="alert">Enter a label and use plain text.</p>}
      <button className="primary">Save connector</button>
      {edge.revision && <button type="button" onClick={() => void flow.save(api => writeEdge(api, edge, true))}>
        Delete connector</button>}
    </form>
  </Modal>;
}

export default function WorkflowCanvas({ flow, library, picker, peek }: {
  flow: Workflow; library: Library; picker: (from?: string) => void; peek: (id: string) => void;
}) {
  const { graph, rows, writable, patch, busy } = flow;
  const goal = flow.goal!;
  const frame = flow.frame!;
  const { zoom, panX, panY } = frame;
  const surface = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<Drag | null>(null);
  const [position, setPosition] = useState<Point>();
  const [title, setTitle] = useState<{ value: string; revision: number }>();
  const [pending, preview] = useState<GoalMember>();
  useLayoutEffect(() => {
    const origin = frame.focusOrigin && surface.current?.querySelector<HTMLElement>(
      '[data-member="' + frame.focusOrigin + '"] .node-open');
    (origin || surface.current)?.focus({ preventScroll: true });
    return () => { flow.cancel.current = null; };
  }, []);
  useLayoutEffect(() => {
    const el = surface.current!;
    function wheel(e: WheelEvent) {
      if (e.target instanceof Element && e.target.closest('button')) return;
      e.preventDefault();
      zoomBy(Math.exp(-e.deltaY * .0015), point(e));
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [zoom, panX, panY]);
  function point(e: { clientX: number; clientY: number }) {
    const rect = surface.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function zoomBy(scale: number, anchor = { x: innerWidth / 2, y: innerHeight / 2 }) {
    if (!drag.current) patch(current => zoomAt(current, anchor, current.zoom * scale));
  }
  function finish(cancel = false) {
    if (cancel && drag.current?.type === 'pan') patch(drag.current.camera);
    for (const id of pointers.current.keys())
      if (surface.current?.hasPointerCapture(id)) surface.current.releasePointerCapture(id);
    pointers.current.clear();
    drag.current = null;
    flow.cancel.current = null;
    setPosition(undefined);
  }
  function start(e: PointerEvent, action: { type: 'pan' } | { type: 'move' | 'link'; member: GoalMember }) {
    if (pointers.current.size >= 2 || e.button !== 0 || (drag.current && (action.type !== 'pan' || drag.current.type !== 'pan'))) return;
    e.stopPropagation();
    const start = point(e);
    surface.current!.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, start);
    drag.current ??= { ...action, start, camera: { zoom, panX, panY } };
    flow.cancel.current = () => finish(true);
  }
  function commit(member: GoalMember, point: Point) {
    if (point.x === member.props.x && point.y === member.props.y) return;
    const next = { ...member, props: { ...member.props, ...point } };
    preview(next);
    void flow.save(api => writeEdge(api, next)).finally(() => preview(undefined));
  }
  function release(e: PointerEvent) {
    const active = drag.current;
    if (!active || !pointers.current.has(e.pointerId)) return;
    const end = point(e);
    const dx = end.x - active.start.x, dy = end.y - active.start.y;
    finish();
    if (active.type === 'move') commit(active.member, move(active.member.props, dx, dy, zoom));
    if (active.type === 'link') {
      const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-member]');
      if (Math.hypot(dx, dy) < 5) picker(active.member.target_id);
      else if (target?.dataset.member) flow.connect(active.member.target_id, target.dataset.member);
    }
  }
  const active = drag.current;
  const members = graph.members.map(member => {
    if (active?.type === 'move' && active.member.edge_id === member.edge_id && position)
      return { ...member, props: { ...member.props, ...position } };
    return pending && pending.edge_id === member.edge_id ? pending : member;
  });
  const readOnly = !writable && !busy;
  useLayoutEffect(() => {
    if (readOnly) setTitle(undefined);
    const active = drag.current;
    if (active && active.type !== 'pan' && (readOnly || !flow.memberIds.has(active.member.target_id))) finish(true);
  }, [readOnly, flow.memberIds]);
  const displayTitle = title?.value ?? goal.title;
  return <section ref={componentRef('goal.canvas', members.length ? 'selected' : 'empty')} className="workflow" aria-label="Workflow Graph Canvas">
    <div className="workflow-surface" ref={surface} tabIndex={-1}
      style={{ backgroundSize: 20 * zoom + 'px ' + 20 * zoom + 'px', backgroundPosition: panX + 'px ' + panY + 'px' }}
      onPointerDown={e => { if (e.target === e.currentTarget) start(e, { type: 'pan' }); }}
      onPointerMove={e => {
        const action = drag.current;
        const before = pointers.current.get(e.pointerId);
        if (!action || !before) return;
        const pt = point(e);
        pointers.current.set(e.pointerId, pt);
        if (action.type === 'pan') {
          const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1];
          if (other) patch(current => zoomAt(current, midpoint(other, before),
            current.zoom * distance(other, pt) / distance(other, before), midpoint(other, pt)));
          else patch(current => ({ panX: current.panX + pt.x - before.x, panY: current.panY + pt.y - before.y }));
        } else setPosition(action.type === 'link' ? world(frame, pt)
          : move(action.member.props, pt.x - action.start.x, pt.y - action.start.y, zoom));
      }}
      onPointerUp={release} onPointerCancel={() => finish(true)}
      onLostPointerCapture={e => { if (pointers.current.has(e.pointerId)) finish(true); }}>
      <div className="workflow-world" style={{ transform: `translate3d(${panX}px,${panY}px,0) scale(${zoom})` }}>
        <ConnectorLayer members={members} links={graph.links} writable={writable}
          preview={active?.type === 'link' && position ? { from: active.member.props, to: position } : undefined}
          edit={edge => flow.edit({ type: 'link', edge })} />
        {members.map(member => {
          const id = member.target_id;
          return <GoalNode key={id} library={library} member={member} row={rows.get(id)!}
            selected={frame.selectedId === id} writable={!readOnly}
            start={(e, type) => { if (!busy) start(e, { type, member }); }}
            nudge={pt => { if (!busy) commit(member, pt); }} remove={() => { if (!busy) flow.remove(member); }}
            connect={() => picker(id)} drill={() => flow.enter(id, id)}
            peek={() => { patch({ selectedId: id }); peek(id); }} />;
        })}
      </div>
    </div>
    <header className="workflow-heading">
      <button className="icon-button" aria-label="Back" onClick={() => flow.leave()}><Icon name="back" size={20} /></button>
      {flow.stack.length > 1 && <nav aria-label="Goal breadcrumbs">{flow.stack.slice(0, -1).map(f =>
        <button key={f.goalId} onClick={() => flow.leave(f.goalId)}>{rows.get(f.goalId)?.title}</button>)}</nav>}
      <div className="goal-title">
        <span aria-hidden="true">{displayTitle || ' '}</span>
        <input aria-label="Goal title" value={displayTitle} maxLength={120} readOnly={!writable}
          onChange={e => setTitle({ value: e.target.value, revision: title?.revision ?? goal.revision })}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape' && title) { e.preventDefault(); setTitle(undefined); }
          }}
          onBlur={() => {
            const value = title?.value.trim();
            setTitle(undefined);
            if (title && value && value !== goal.title)
              void flow.save(api => rename(api, goal.entityId, title.revision, { ...goal.record, title: value }));
          }} />
      </div>
    </header>
    <div className="workflow-tools">
      <button className="icon-button" aria-label="Zoom out" onClick={() => zoomBy(.8)}><Icon name="minus" /></button>
      <span>{Math.round(zoom * 100)}%</span>
      <button className="icon-button" aria-label="Zoom in" onClick={() => zoomBy(1.25)}><Icon name="plus" /></button>
      <button onClick={() => patch(initialCamera)}>Reset View</button>
      {!readOnly && <button className="primary" disabled={!writable} onClick={() => picker()}>Add to Workflow</button>}
    </div>
    {!members.length && <p className="workflow-empty">{readOnly ? 'No members' : 'Add a member to begin.'}</p>}
    {(busy || flow.message || readOnly) && <p role="status">{busy ? 'Saving…' : flow.message || 'Read only'}</p>}
    {flow.dialog && writable && <Editor flow={flow} />}
  </section>;
}
