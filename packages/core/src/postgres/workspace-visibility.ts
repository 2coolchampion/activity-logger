import { workspaceDtos, type WorkspaceTrait } from '../workspace/contracts.ts';
import { visibility } from './library-graph.ts';

// Only repository constants are interpolated in these predicates.
export const workspaceNames = Object.keys(workspaceDtos)
  .map((name) => "'" + name + "'")
  .join(',');
const relations = ['verified_by', 'goal_member', 'goal_link'];
export const workspaceRelations = relations.map((name) => "'" + name + "'").join(',');
export function isWorkspaceTrait(name: unknown): name is WorkspaceTrait {
  return typeof name === 'string' && Object.hasOwn(workspaceDtos, name);
}
export function isWorkspaceEdge(name: unknown) {
  return typeof name === 'string' && relations.includes(name);
}

export const workspaceVisibility = `${visibility(false, true)}, hidden_documents AS (
 SELECT w.entity_id FROM traits w JOIN denied d ON w.entity_id=d.id
 WHERE w.tenant_id=$1 AND w.trait_name IN (${workspaceNames})
)`;
export const visibleDocument = 'NOT EXISTS (SELECT FROM hidden_documents h WHERE h.entity_id=e.entity_id)';
export const visibleTrait = `${visibleDocument} AND (t.trait_name NOT IN (${workspaceNames}) OR
  (t.scope_key='global' AND NOT EXISTS (SELECT FROM denied WHERE id=t.entity_id)))`;
export const visibleEdge = `NOT EXISTS (SELECT FROM hidden_documents h
  WHERE h.entity_id IN (l.source_id,l.target_id,l.scope_entity_id)) AND (l.relation_type NOT IN (${workspaceRelations}) OR
  NOT EXISTS (SELECT FROM denied WHERE id IN (l.source_id,l.target_id,l.scope_entity_id)))`;

// A generic Entity stays subject to the existing sync policy. Withhold the
// identity of a denied workspace document as well as its data and links.
export const syncVisible = `NOT EXISTS (
  SELECT FROM denied d WHERE d.id=ANY(r.deps) AND (
    (r.kind='trait' AND r.payload->>'trait_name' IN (${workspaceNames}))
    OR (r.kind='edge' AND r.payload->>'relation_type' IN (${workspaceRelations}))
    OR EXISTS (SELECT FROM traits w WHERE w.tenant_id=$1 AND w.entity_id=d.id
               AND w.trait_name IN (${workspaceNames}))
  )
)`;
