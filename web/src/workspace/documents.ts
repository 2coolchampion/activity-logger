import { docs, lessons } from '../learn/seeds';
import { ActionError } from '@activity-logger/core';
import {
  verifyWorkspaceRecord, workspaceSchemas, type Diagnostic, type KeymapConfig,
  type WorkspaceTrait, type GoalEdge,
} from '@activity-logger/core/workspace';
import type { Client } from '../library/client';
import { defaults, keymap, kinds, specs, verifier } from './defaults';

type Page = Awaited<ReturnType<typeof page>>;
type Document = Extract<Page['records'][number], { trait_name: string }>;
type Reference = Pick<Document, 'entity_id' | 'revision'>;
export type Choice = { entity_id: string; title: string; kind: 'code' | 'text' | 'entity' };
export type Workspace = {
  choices?: Choice[];
  goalEdges?: GoalEdge[];
  partition: string;
  status: 'unavailable' | 'empty' | 'ready' | 'invalid';
  records: Document[];
  diagnostics: Diagnostic[];
  repair?: Reference;
  duplicates?: { kind: typeof keymap | typeof verifier; target: WorkspaceTrait; choices: Reference[] };
};
export type Draft = {
  partition: string;
  base: number;
  entity?: string;
  pending: true;
  config: KeymapConfig;
  memoryOnly?: boolean;
};

export function workspacePartition(session: string, actions: string[]) {
  return JSON.stringify([session, [...actions].sort()]);
}

// A shipped lesson and a synced override can share a slug and even identical text.
export function lessonVersion(workspace: Workspace | undefined, slug: string) {
  const record = workspace?.records.find(row => row.trait_name === '#feature-lesson' &&
    row.data && 'slug' in row.data && row.data.slug === slug && row.data.kind === 'demo');
  return record && JSON.stringify([record.entity_id, record.revision, record.data]);
}

export function activeMap(workspace?: Workspace) {
  const row = workspace?.records.find(r => r.trait_name === keymap);
  const spec = workspace?.records.find(r => r.trait_name === verifier &&
    r.data && 'target' in r.data && r.data.target === keymap);
  return {
    config: row?.data && 'bindings' in row.data ? row.data : defaults,
    ref: row ?? workspace?.repair,
    spec: spec?.data && 'target' in spec.data ? spec.data : specs[keymap],
  };
}

export function validDraft(draft?: Draft, workspace?: Workspace) {
  if (draft && workspace && draft.partition === workspace.partition && draft.pending === true &&
      Number.isSafeInteger(draft.base) && draft.base >= 0 &&
      verifyWorkspaceRecord(keymap, draft.config, activeMap(workspace).spec).valid) return draft;
}

function page(api: Client, kind: WorkspaceTrait, after?: string) {
  return api.invoke('workspace_list', { kind, limit: 25, after });
}

function invalid(partition: string, diagnostics: Diagnostic[] = []): Workspace {
  return { partition, status: 'invalid', records: [], diagnostics: diagnostics.length ? diagnostics.slice(0, 32) :
    [{ path: '$', code: 'INVALID_LINK', message: 'Check the workspace schemas, duplicate records and verifier links.' }] };
}

function ambiguous(partition: string, kind: typeof keymap | typeof verifier, target: WorkspaceTrait,
  rows: Document[]): Workspace {
  return {
    ...invalid(partition, [{ path: '$', code: 'DUPLICATE_DOCUMENT', message: 'Choose a duplicate to remove.' }]),
    duplicates: { kind, target, choices: rows.map(({ entity_id, revision }) => ({ entity_id, revision })) },
  };
}

// Recheck persisted projections too. Never choose the first of multiple profiles or verifiers.
export function validateDocuments(partition: string, rows: Document[]): Workspace {
  const specsByTarget = new Map<string, Document>();
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row.entity_id || ids.has(row.entity_id) || !Number.isSafeInteger(row.revision) || row.revision <= 0 ||
        row.schema_version !== 1 || row.active_version !== 1 || !kinds.includes(row.trait_name))
      return invalid(partition);
    ids.add(row.entity_id);
    if (row.trait_name !== verifier) continue;
    const result = verifyWorkspaceRecord(verifier, row.data);
    if (row.verifier_id !== null || row.link_revision !== null || row.verifier_revision !== null ||
        row.schema_status !== 'compatible' || row.diagnostics.length ||
        !result.valid || !row.data || !('target' in row.data))
      return invalid(partition, result.diagnostics);
    const prior = specsByTarget.get(row.data.target);
    if (prior) return ambiguous(partition, verifier, row.data.target, [prior, row]);
    specsByTarget.set(row.data.target, row);
  }
  const identities = new Set<string>();
  for (const { data } of rows) {
    if (!data || typeof data !== 'object') continue;
    const key = 'slug' in data ? 'lesson:' + data.slug : 'componentId' in data ? 'doc:' + data.componentId : undefined;
    if (!key) continue;
    if (identities.has(key)) return invalid(partition, [{ path: '$', code: 'DUPLICATE_DOCUMENT',
      message: 'Resolve duplicate lesson or component documents.' }]);
    identities.add(key);
  }
  const profiles = rows.filter(row => row.trait_name === keymap);
  if (profiles.length > 1) return ambiguous(partition, keymap, keymap, profiles);
  for (const row of rows) {
    if (row.trait_name === verifier) continue;
    const spec = specsByTarget.get(row.trait_name);
    if (!spec || spec.entity_id !== row.verifier_id || spec.revision !== row.verifier_revision ||
        !Number.isSafeInteger(row.link_revision) || (row.link_revision ?? 0) <= 0) return invalid(partition);
    const result = verifyWorkspaceRecord(row.trait_name, row.data, spec.data);
    if (!result.valid || row.schema_status !== 'compatible' || row.diagnostics.length) {
      const failure = invalid(partition, row.diagnostics.length ? row.diagnostics : result.diagnostics);
      if (row.trait_name === keymap) {
        failure.records = [spec];
        failure.repair = { entity_id: row.entity_id, revision: row.revision };
      }
      return failure;
    }
  }
  return { partition, status: rows.some(r => r.trait_name === keymap) ? 'ready' : 'empty',
    records: rows, diagnostics: [] };
}

export async function loadWorkspace(api: Client, partition: string, actions: string[]): Promise<Workspace> {
  const unavailable: Workspace = { partition, status: 'unavailable', records: [], diagnostics: [] };
  if (!actions.includes('workspace_list')) return unavailable;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      let seq: number | undefined;
      let changed = false;
      const pages = await Promise.allSettled(kinds.map(async kind => {
        const rows: Document[] = [];
        let after: string | undefined;
        do {
          const result: Page = await page(api, kind, after);
          seq ??= result.seq;
          if (seq !== result.seq) { changed = true; break; }
          for (const row of result.records) {
            if (!('trait_name' in row) || row.trait_name !== kind) return null;
            rows.push(row);
          }
          if (after && result.next && result.next <= after) return null;
          after = result.next ?? undefined;
        } while (after);
        return rows;
      }));
      // Optional projection failures must never obscure a denial on a sibling page.
      for (const batch of pages) {
        if (batch.status === 'rejected' && [401, 403].includes(batch.reason?.status)) throw batch.reason;
      }
      const rows: Document[] = [];
      for (const batch of pages) {
        if (batch.status === 'rejected') throw batch.reason;
        if (batch.value === null) return invalid(partition);
        for (const row of batch.value) rows.push(row);
      }
      if (changed) continue;
      const workspace = validateDocuments(partition, rows);
      if (workspace.status === 'invalid') return workspace;
      const graph = await readGraph(api, workspace, actions, seq!);
      if (graph) return { ...workspace, ...graph };
    }
    return invalid(partition);
  } catch (error) {
    if (error instanceof ActionError && error.status === 404) return unavailable;
    if (error instanceof SyntaxError || (error instanceof Error && error.name === 'ZodError')) return invalid(partition);
    throw error;
  }
}

// Both cursors belong to the same sequence as the verified documents.
// An outgoing link may point to a member on a later page.
async function readGraph(api: Client, workspace: Workspace, actions: string[], seq: number) {
  const choices: Choice[] = [];
  const edges = new Map<string, GoalEdge>();
  if (actions.includes('workspace_choices')) {
    let after: string | undefined;
    do {
      const result = await api.invoke('workspace_choices', { query: '', after, limit: 25 });
      if (result.seq !== seq || (after && result.next && result.next <= after)) return;
      choices.push(...result.records);
      after = result.next ?? undefined;
    } while (after);
  }
  for (const goal of workspace.records.filter(r => r.trait_name === '#goal')) {
    let after: string | undefined;
    do {
      let after_edge: string | undefined;
      let next: string | null;
      do {
        const result: Page = await api.invoke('workspace_list', {
          kind: 'goal-members', goal_id: goal.entity_id, limit: 25, after, after_edge,
        });
        if (result.seq !== seq || (after_edge && result.next_edge && result.next_edge <= after_edge)) return;
        for (const row of result.records) {
          if (!('links' in row)) return;
          const { links, ...member } = row;
          edges.set(member.edge_id, member);
          for (const link of links) edges.set(link.edge_id, link);
        }
        next = result.next;
        after_edge = result.next_edge;
      } while (after_edge);
      if (after && next && next <= after) return;
      after = next ?? undefined;
    } while (after);
  }
  return { goalEdges: [...edges.values()], choices };
}

// PostgreSQL jsonb does not retain object key order.
function canonical(data: unknown): string {
  return JSON.stringify(data, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
}

export class WorkspaceConflict extends Error {}

// Retain operation IDs across lost acknowledgements. Replaying entity_create
// returns the same UUID. Every retry starts with fresh schemas and documents.
export async function provision(api: Client, partition: string, operations: Map<string, string>) {
  const actions = (await api.discoverSync()).actions.map(a => a.name);
  if (!['schema_list', 'schema_apply', 'workspace_list', 'workspace_validate', 'entity_create', 'trait_put',
    'edge_create'].every(name => actions.includes(name))) throw Error('Workspace permissions unavailable.');
  function operation(step: string) {
    if (!operations.has(step)) operations.set(step, crypto.randomUUID());
    return { operation_id: operations.get(step)! };
  }
  const { schemas } = await api.invoke('schema_list', {});
  const missing = kinds.filter(name => {
    const row = schemas.find(r => r.trait_name === name);
    if (row && (row.active_version !== 1 || row.sync_policy !== 'eager' ||
        canonical(row.schema) !== canonical(workspaceSchemas[name]))) throw new WorkspaceConflict();
    return !row;
  });
  for (const trait_name of missing) {
    await api.invoke('schema_apply', { ...operation('schema:' + trait_name), trait_name,
      base_version: 0, schema: workspaceSchemas[trait_name], sync_policy: 'eager' });
  }
  const existing = await loadWorkspace(api, partition, actions);
  if (existing.status === 'invalid' || existing.status === 'unavailable') throw new WorkspaceConflict();
  const targets = new Map<WorkspaceTrait, string>();
  for (const data of Object.values(specs)) {
    const found = existing.records.find(r => r.trait_name === verifier && r.data &&
      'target' in r.data && r.data.target === data.target);
    const entity_id = found?.entity_id ??
      (await api.invoke('entity_create', operation('verifier:' + data.target))).entity_id;
    if (!found) {
      const put = await api.invoke('trait_put', { ...operation('spec:' + entity_id),
        entity_id, trait_name: verifier, data, base_revision: 0 });
      if (put.status !== 'set') throw new WorkspaceConflict();
    }
    targets.set(data.target, entity_id);
  }
  // Insert absent identities only. Never overwrite an owner's revision on upgrade.
  for (const [trait_name, seeds] of [['#component-doc', docs], ['#feature-lesson', lessons]] as const) {
    const target_id = targets.get(trait_name)!;
    const spec = existing.records.find(row => row.entity_id === target_id)?.data;
    for (const data of seeds) {
      const id = 'slug' in data ? data.slug : data.componentId;
      if (existing.records.some(row => row.trait_name === trait_name && row.data &&
          ('slug' in row.data ? row.data.slug === id : 'componentId' in row.data && row.data.componentId === id))) continue;
      if (!verifyWorkspaceRecord(trait_name, data, spec).valid) throw new WorkspaceConflict();
      const name = trait_name + ':' + id;
      const { entity_id } = await api.invoke('entity_create', operation(name));
      const link = await api.invoke('edge_create', { ...operation('link:' + name + target_id), source_id: entity_id,
        target_id, relation_type: 'verified_by', props: { contract: 1 }, base_revision: 0 });
      if (link.status !== 'upserted') throw new WorkspaceConflict();
      const put = await api.invoke('trait_put', { ...operation('put:' + name), entity_id, trait_name,
        data, base_revision: 0 });
      if (put.status !== 'set') throw new WorkspaceConflict();
    }
  }
  const target_id = targets.get(keymap);
  if (existing.status === 'empty' && target_id) {
    const { entity_id } = await api.invoke('entity_create', operation('profile'));
    const link = await api.invoke('edge_create', { ...operation('link:' + target_id), source_id: entity_id,
      target_id, relation_type: 'verified_by', props: { contract: 1 }, base_revision: 0 });
    if (link.status !== 'upserted') throw new WorkspaceConflict();
    const put = await api.invoke('trait_put', { ...operation('config'), entity_id, trait_name: keymap,
      data: defaults, base_revision: 0 });
    if (put.status !== 'set') throw new WorkspaceConflict();
  }
  if ((await loadWorkspace(api, partition, actions)).status !== 'ready') throw new WorkspaceConflict();
  operations.clear();
}

export async function publishMap(api: Client, ref: Reference, data: KeymapConfig, operation_id: string) {
  if (!Number.isSafeInteger(ref.revision) || ref.revision <= 0) throw new WorkspaceConflict();
  const input = { entity_id: ref.entity_id, trait_name: keymap, data } as const;
  const validation = await api.invoke('workspace_validate', input);
  if (!validation.valid) return validation.diagnostics;
  try {
    const receipt = await api.invoke('trait_put', { ...input, base_revision: ref.revision, operation_id });
    if (receipt.status !== 'set') throw new WorkspaceConflict();
  } catch (error) {
    if (error instanceof WorkspaceConflict || (error instanceof ActionError && error.status === 409))
      throw new WorkspaceConflict();
    if (error instanceof ActionError && [400, 422].includes(error.status)) {
      const check = await api.invoke('workspace_validate', input);
      if (!check.valid) return check.diagnostics;
    }
    throw error;
  }
  return [];
}

// Only the selected global Trait is removed. The server also rejects deleting
// a verifier in use. Never guess which profile the owner meant to retain.
export async function removeDuplicate(api: Client, workspace: Workspace, selected: string) {
  const duplicate = workspace.duplicates;
  const choice = duplicate?.choices.find(row => row.entity_id === selected);
  if (!choice || !duplicate) throw new WorkspaceConflict();
  const actions = (await api.discoverSync()).actions.map(a => a.name);
  if (!actions.includes('trait_delete')) throw new WorkspaceConflict();
  const latest = await loadWorkspace(api, workspace.partition, actions);
  if (canonical(latest.duplicates) !== canonical(duplicate)) throw new WorkspaceConflict();
  await api.invoke('trait_delete', { operation_id: crypto.randomUUID(), entity_id: selected,
    trait_name: duplicate.kind, base_revision: choice.revision });
}
