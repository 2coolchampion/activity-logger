import {docs,lessons} from '../src/learn/seeds';
import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { ActionError } from '@activity-logger/core';
import { openReplica, PartitionChanged } from '../src/library/replica-db';
import {
  libraryEpoch, libraryTransaction, purgeWorkspace, replaceLibrary, restoreWorkspace, writeDraft,
} from '../src/library/cache';
import type { Client } from '../src/library/client';
import {
  activeMap, loadWorkspace, provision, publishMap, validateDocuments, workspacePartition, WorkspaceConflict,
  type Draft, type Workspace,
} from '../src/workspace/documents';
import { defaults, keymap, kinds, specs, verifier } from '../src/workspace/defaults';

const actions = ['workspace_list', 'source_list'];
const partition = workspacePartition('session', actions);
const spec = { entity_id: crypto.randomUUID(), revision: 3, trait_name: verifier, data: specs[keymap],
  schema_version: 1, active_version: 1, schema_status: 'compatible', diagnostics: [],
  link_revision: null, verifier_id: null, verifier_revision: null } as const;
const row = { ...spec, entity_id: crypto.randomUUID(), trait_name: keymap, data: defaults,
  link_revision: 1, verifier_id: spec.entity_id, verifier_revision: 3 } as const;
const rows: Workspace['records'] = [{ ...spec, diagnostics: [] }, { ...row, diagnostics: [] }];
const mock = (invoke: unknown) => ({ invoke } as Client);

it('rejects broken links, invalid data and duplicate keymaps or verifiers without persisting the payload', () => {
  for (const records of [[...rows, { ...rows[1], entity_id: crypto.randomUUID() }],
    [...rows, { ...rows[0], entity_id: crypto.randomUUID() }],
    [rows[0], { ...rows[1], verifier_revision: 4 }], [rows[1]],
    [rows[0], { ...rows[1], data: { ...defaults, bindings: [{ id: 'x', action: 'private', when: '', keys: ['a'] }] } }]]) {
    const workspace = validateDocuments(partition, records);
    expect(workspace.status).toBe('invalid');
    expect(activeMap(workspace).config).toBe(defaults);
    expect(JSON.stringify(workspace)).not.toContain('private');
  }
});

it('restarts mixed sequence reads, pages every kind and distinguishes old servers, empty and denied', async () => {
  const invoke = vi.fn(async (_name: string, { kind, after }: { kind: string; after?: string }) => ({
    records: after ? [] : rows.filter(row => row.trait_name === kind),
    next: !after && kind === verifier ? crypto.randomUUID() : null, seq: 2,
  }));
  invoke.mockResolvedValueOnce({ records: [], next: null, seq: 1 });
  expect((await loadWorkspace(mock(invoke), partition, [])).status).toBe('unavailable');
  expect(invoke).not.toHaveBeenCalled();
  expect((await loadWorkspace(mock(invoke), partition, actions)).status).toBe('ready');
  expect(invoke.mock.calls.length).toBeGreaterThan(2 * kinds.length);
  invoke.mockResolvedValue({ records: [], next: null, seq: 1 });
  expect((await loadWorkspace(mock(invoke), partition, actions)).status).toBe('empty');
  for (const status of [401, 403]) {
    invoke.mockRejectedValue(new ActionError(status, 'denied', 'denied'));
    await expect(loadWorkspace(mock(invoke), partition, actions)).rejects.toMatchObject({ status });
  }
});

it('carries only verified same-partition drafts and fences writes from a cleared tab', async () => {
  const db = await openReplica(crypto.randomUUID());
  const epoch = await libraryEpoch(db);
  const workspace = validateDocuments(partition, rows);
  const expires = Date.now() + 60000;
  const draft: Draft = { partition, pending: true, base: 3, config: { ...defaults, bindings: [] } };
  await libraryTransaction(db, () => replaceLibrary(undefined, 'session', expires, [], workspace));
  const saved = await writeDraft(db, epoch, 'session', partition, draft);
  expect(restoreWorkspace(saved!).draft).toEqual(draft);
  expect(restoreWorkspace({ ...saved!, session: 'other' }).draft).toBeUndefined();
  expect(replaceLibrary(saved, 'session', expires, [], workspace).draft).toEqual(draft);
  expect(replaceLibrary(saved, 'session', expires, [], { ...workspace, partition: 'other' }).draft).toBeUndefined();
  expect(workspacePartition('session', [...actions].reverse())).toBe(partition);
  await purgeWorkspace(db);
  expect((await libraryTransaction(db))?.workspace).toBeUndefined();
  expect((await libraryTransaction(db))?.draft).toBeUndefined();
  await expect(writeDraft(db, epoch, 'session', partition, draft)).rejects.toBeInstanceOf(PartitionChanged);
  db.close();
});

it('checks schemas before writing, provisions verifiers before linking a profile and never overwrites a schema', async () => {
  const records: unknown[] = [];
  const writes: string[] = [];
  const ids = new Set<string>();
  let incompatible = true;
  const api = {
    discoverSync: async () => ({ actions: ['workspace_list', 'workspace_validate', 'schema_list', 'schema_apply',
      'entity_create', 'edge_create', 'trait_put'].map(name => ({ name })) }),
    invoke: vi.fn(async (name, input) => {
      if (name === 'schema_list') return { schemas: incompatible ? [{ trait_name: keymap, active_version: 2 }] : [] };
      if (name === 'workspace_list') return { records: records.length ? rows.filter(r => r.trait_name === input.kind) : [],
        next: null, seq: records.length };
      expect(ids.has(input.operation_id)).toBe(false);
      ids.add(input.operation_id);
      writes.push(name);
      if (name === 'entity_create') return { entity_id: crypto.randomUUID() };
      if (name === 'edge_create') return { status: 'upserted' };
      if (name === 'trait_put') { records.push(input); return { status: 'set' }; }
      expect(input).toMatchObject({ base_version: 0, sync_policy: 'eager' });
    }),
  } as unknown as Client;
  await expect(provision(api, partition, new Map())).rejects.toBeInstanceOf(WorkspaceConflict);
  expect(writes).toEqual([]);
  incompatible = false;
  await provision(api, partition, new Map());
  expect(writes.slice(0, 6)).toEqual(Array(6).fill('schema_apply'));
  expect(writes.slice(-3)).toEqual(['entity_create', 'edge_create', 'trait_put']);
  expect(records).toHaveLength(6 + docs.length + lessons.length);
  expect(records.at(-1)).toMatchObject({ trait_name: keymap, base_revision: 0 });
});

it('honors both forms of conflict and repeats validation after a rejected save', async () => {
  for (const status of [409, 200, 422]) {
    const invoke = vi.fn().mockResolvedValueOnce({ valid: true });
    if (status === 200) invoke.mockResolvedValueOnce({ status: 'conflict' });
    else invoke.mockRejectedValueOnce(new ActionError(status, 'error', 'error'));
    invoke.mockResolvedValueOnce({ valid: false, diagnostics: [{ code: 'OVERLAP' }] });
    const save = publishMap(mock(invoke), row, defaults, 'op');
    if (status === 422) await expect(save).resolves.toEqual([{ code: 'OVERLAP' }]);
    else await expect(save).rejects.toBeInstanceOf(WorkspaceConflict);
    expect(invoke.mock.calls[1]).toEqual(['trait_put', expect.objectContaining({ base_revision: row.revision })]);
  }
});

it('quarantines duplicates and rechecks the observed revision before explicit repair', async () => {
  const { removeDuplicate } = await import('../src/workspace/documents');
  const extra = { ...rows[1], entity_id: crypto.randomUUID() };
  const records = [...rows, extra];
  const workspace = validateDocuments(partition, records);
  expect(workspace.records).toEqual([]);
  const invoke = vi.fn(async (name: string, input: { kind: string }) => {
    if (name === 'workspace_list') return { records: records.filter(r => r.trait_name === input.kind), next: null, seq: 1 };
    return { status: 'deleted' };
  });
  const api = { invoke, discoverSync: async () => ({ actions: [...actions, 'trait_delete'].map(name => ({ name })) }) };
  extra.revision++;
  await expect(removeDuplicate(api as unknown as Client, workspace, extra.entity_id)).rejects.toBeInstanceOf(WorkspaceConflict);
  expect(invoke.mock.calls.every(([name]) => name === 'workspace_list')).toBe(true);
  await removeDuplicate(api as unknown as Client, validateDocuments(partition, records), extra.entity_id);
  expect(invoke.mock.calls.at(-1)).toEqual(['trait_delete', expect.objectContaining({
    entity_id: extra.entity_id, base_revision: extra.revision, trait_name: keymap,
  })]);
});
