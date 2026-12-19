import { componentRef } from '../learn/registry';
import type { GoalLink, GoalMember } from '@activity-logger/core/workspace';
import { connectorRoute, height, width, type Point } from './geometry';

export function ConnectorLayer({ members, links, preview, edit, writable }: {
  members: GoalMember[]; links: GoalLink[]; preview?: { from: Point; to: Point };
  edit: (edge: GoalLink) => void; writable: boolean;
}) {
  const positions = new Map(members.map(m => [m.target_id, m.props]));
  const pairs = new Set(links.map(edge => edge.source_id + '/' + edge.target_id));
  const paths = links.map(edge => {
    const reciprocal = pairs.has(edge.target_id + '/' + edge.source_id);
    const route = connectorRoute(positions.get(edge.source_id)!, positions.get(edge.target_id)!, positions.values(), reciprocal);
    return { ...route, edge };
  });
  return <>
    <svg className="goal-paths" width="1" height="1" aria-hidden="true">
      <defs><marker id="direction" refX="8" refY="4" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="8" orient="auto">
        <path d="M0 0L8 4L0 8Z" fill="currentColor" />
      </marker></defs>
      {paths.map(({ path, leader, edge }) => <g key={edge.edge_id}>
        {leader && <path d={leader} stroke="currentColor" strokeOpacity=".6" />}
        <path d={path} stroke="currentColor" strokeWidth="1.75" fill="none" markerEnd="url(#direction)" />
        {writable && <path className="goal-hit" d={path} onClick={() => edit(edge)} />}
      </g>)}
      {preview && <line x1={preview.from.x + width} y1={preview.from.y + height / 2}
        x2={preview.to.x} y2={preview.to.y} stroke="var(--accent-focus)" strokeDasharray="5 4" />}
    </svg>
    {paths.map(({ x, y, maxWidth, edge }) => {
      const { label, condition } = edge.props;
      return <button ref={componentRef('goal.connector', 'idle')} className="goal-label" key={edge.edge_id} style={{ left: x, top: y, maxWidth }}
        title={[label, condition].filter(Boolean).join(' · ')} disabled={!writable} onClick={() => edit(edge)}>
        <strong>{label}</strong>{condition && <small>{condition}</small>}
      </button>;
    })}
  </>;
}
