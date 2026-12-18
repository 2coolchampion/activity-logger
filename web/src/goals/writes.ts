import { GoalRecord, ConditionRecord, type GoalLink, type GoalEdge } from '@activity-logger/core/workspace';
import type { Client } from '../library/client';
import { WorkspaceConflict, type Workspace } from '../workspace/documents';

export type DocumentKind = '#goal' | '#condition';
export function verifierFor(workspace: Workspace | undefined, kind: DocumentKind) {
  return workspace?.records.find(r => r.trait_name === '#verifier-spec' &&
    r.data && 'target' in r.data && r.data.target === kind)?.entity_id;
}

const operation = () => ({ operation_id: crypto.randomUUID() });

// Retain all three operation IDs until the form changes.
export function prepareDocument(kind: DocumentKind, title: string, verifier: string) {
  const data = kind === '#goal' ? GoalRecord.parse({ v: 1, title, icon: 'project' })
    : ConditionRecord.parse({ v: 1, title });
  const create = operation(), link = operation(), put = operation();
  return async (api: Client) => {
    const { entity_id } = await api.invoke('entity_create', create);
    const receipt = await api.invoke('edge_create', { ...link, source_id: entity_id, target_id: verifier,
      relation_type: 'verified_by', props: { contract: 1 }, base_revision: 0 });
    if (receipt.status !== 'upserted') throw new WorkspaceConflict();
    const saved = await api.invoke('trait_put', { ...put, entity_id, trait_name: kind, data, base_revision: 0 });
    if (saved.status !== 'set') throw new WorkspaceConflict();
    return { entity_id };
  };
}

export async function rename(api: Client, entity_id: string, base_revision: number, data: GoalRecord) {
  const receipt = await api.invoke('trait_put', { ...operation(), entity_id, trait_name: '#goal',
    base_revision, data: GoalRecord.parse(data) });
  if (receipt.status !== 'set') throw new WorkspaceConflict();
}

export async function writeEdge(api: Client, edge: GoalEdge, remove = false, links: GoalLink[] = []) {
  const { source_id, target_id, scope, relation_type, revision, sort_order, props } = edge;
  const key = { ...operation(), source_id, target_id, scope, relation_type };
  if (remove) {
    if (!revision) throw new WorkspaceConflict();
    const incident_links = links.map(({ edge_id, revision }) => {
      if (!edge_id || !revision) throw new WorkspaceConflict();
      return { edge_id, revision };
    });
    return api.invoke('edge_delete', { ...key, base_revision: revision,
      ...(relation_type === 'goal_member' && { incident_links }) });
  }
  const input = { ...key, sort_order, props };
  const result = revision
    ? await api.invoke('edge_update', { ...input, base_revision: revision })
    : await api.invoke('edge_create', { ...input, base_revision: 0 });
  if (result.status !== 'upserted') throw new WorkspaceConflict();
}
