import { componentRef } from '../learn/registry';
import type { GoalLink, GoalMember } from '@activity-logger/core/workspace';
import { height, width, type Point } from './geometry';

// Bend out of the 24px gap so the text stays clear of adjacent cards.
// Reversing a pair puts its label on the opposite side.
function curve(a: Point, b: Point) {
  const horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
  const direction = (horizontal ? b.x >= a.x : b.y >= a.y) ? 1 : -1;
  const dx = horizontal ? 0 : direction * width / 2;
  const dy = horizontal ? -direction * height / 2 : 0;
  const from = { x: a.x + width / 2 + dx, y: a.y + height / 2 + dy };
  const to = { x: b.x + width / 2 + dx, y: b.y + height / 2 + dy };
  const x = (from.x + to.x) / 2 + dx * .94, y = (from.y + to.y) / 2 + dy * .8;
  return { x, y, path: `M ${from.x} ${from.y} C ${from.x + dx * 1.25} ${from.y + dy * 1.07} ${to.x + dx * 1.25} ${to.y + dy * 1.07} ${to.x} ${to.y}` };
}

export function ConnectorLayer({ members, links, preview, edit, writable }: {
  members: GoalMember[]; links: GoalLink[]; preview?: { from: Point; to: Point };
  edit: (edge: GoalLink) => void; writable: boolean;
}) {
  const positions = new Map(members.map(m => [m.target_id, m.props]));
  const paths = links.map(edge => ({ ...curve(positions.get(edge.source_id)!, positions.get(edge.target_id)!), edge }));
  return <>
    <svg className="goal-paths" width="1" height="1" aria-hidden="true">
      <defs><marker id="direction" refX="8" refY="4" markerWidth="9" markerHeight="8" orient="auto">
        <path d="M0 0L8 4L0 8Z" fill="currentColor" />
      </marker></defs>
      {paths.map(({ path, edge }) => <g key={edge.edge_id}>
        <path d={path} stroke="currentColor" strokeWidth="1.5" fill="none" markerEnd="url(#direction)" />
        {writable && <path className="goal-hit" d={path} onClick={() => edit(edge)} />}
      </g>)}
      {preview && <line x1={preview.from.x + width} y1={preview.from.y + height / 2}
        x2={preview.to.x} y2={preview.to.y} stroke="var(--accent-focus)" strokeDasharray="5 4" />}
    </svg>
    {paths.map(({ x, y, edge }) => {
      const { label, condition } = edge.props;
      return <button ref={componentRef('goal.connector', 'idle')} className="goal-label"  key={edge.edge_id} style={{ left: x, top: y }}
        title={[label, condition].filter(Boolean).join(' · ')} disabled={!writable} onClick={() => edit(edge)}>
        <strong>{label}</strong>{condition && <small>{condition}</small>}
      </button>;
    })}
  </>;
}
