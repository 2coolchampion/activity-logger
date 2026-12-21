import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import type { LibraryItem } from '@activity-logger/core';
import { rankCandidates, searchCanvas } from '@activity-logger/core/layout';
import { createWebActions } from '../src/v2-actions';
import { clearAllReplicas, openReplica } from '../src/library/replica-db';
import { libraryEpoch, libraryTransaction, recordPair, replaceLibrary } from '../src/library/cache';
import { projectLibrary } from '../src/library/projection';
import { currentHits } from '../src/library/useMatches';
import { upload } from '../src/library/upload';

const voice: LibraryItem = { entity_id: crypto.randomUUID(), kind: 'voice', text: 'Čamac je ovdje',
  source_ids: [], revision: 1, status: 'ready' };
const image: LibraryItem = { ...voice, entity_id: crypto.randomUUID(), kind: 'image', text: '',
  visual: { style: 'Modern', composition: 'Rule of thirds', palette: ['indigo'] } };
const note: LibraryItem = { ...voice, entity_id: crypto.randomUUID(), kind: 'text', text: 'Code' };

it.each([
  ['image/png', 20_000_000, true],
  ['image/jpeg', 20_000_001, false],
  ['image/png', 33_554_432, false],
  ['audio/mp4', 20_000_001, true],
  ['audio/x-m4a', 33_554_432, true],
  ['audio/mp4', 33_554_433, false],
])('checks %s at %i bytes before reading or staging', (type, size, accepted) => {
  const file = new File([], 'sample', { type });
  Object.defineProperty(file, 'size', { value: size });
  const read = vi.spyOn(file, 'arrayBuffer');
  const prepare = () => upload(file, {
    source_id: 'sample', source_version: 'one', captured_at: new Date().toISOString(), base_revision: 0,
  });
  if (accepted) expect(prepare()).toBeTypeOf('function');
  else expect(prepare).toThrow();
  expect(read).not.toHaveBeenCalled();
});

describe('Canvas library', () => {
  it('filters offline, rejects stale revisions and feeds only current similarity to Ranker', () => {
    const { cards, byId } = projectLibrary([voice, image, note]);
    expect(searchCanvas(cards, 'čamac').hits[0]?.entityId).toBe(voice.entity_id);
    expect(searchCanvas(cards, '#indigo #rule-of-thirds #modern').hits[0]?.entityId).toBe(image.entity_id);
    const hit = { entity_id: image.entity_id, revision: 1, kind: image.kind, source_ids: [],
      snippet: 'untrusted', score: 1, similarity: 0.85 };
    const allowed = currentHits([hit, { ...hit, revision: 2 }, { ...hit, entity_id: crypto.randomUUID() }], byId);
    expect(allowed).toEqual([hit]);
    const ranked = rankCandidates({ items: cards.map(item => ({ ...item,
      similarity: allowed.find(entry => entry.entity_id === item.entityId)?.similarity })),
      edges: [], nowMs: 0, coOpenAffinities: [], focusIds: [voice.entity_id] });
    expect(ranked[0].entityId).toBe(image.entity_id);
  });

  it('drops history with revoked items, switches partitions, and fences late writes on logout', async () => {
    const db = await openReplica(crypto.randomUUID());
    try {
      const expires = Date.now() + 60000;
      const epoch = await libraryEpoch(db);
      const put = (session: string, items: LibraryItem[]) => libraryTransaction(db,
        old => replaceLibrary(old, session, expires, items), epoch);
      await put('one', [voice, image, note]);
      await recordPair(db, 'one', voice.entity_id, image.entity_id);
      expect(await recordPair(db, 'one', image.entity_id, voice.entity_id)).toMatchObject([{ count: 2 }]);
      expect(await put('one', [note, voice])).toMatchObject({ history: [] });
      expect(await recordPair(db, 'one', image.entity_id, voice.entity_id)).toEqual([]);
      await recordPair(db, 'one', note.entity_id, voice.entity_id);
      expect(await put('two', [image])).toMatchObject({ history: [], items: [image] });
      await clearAllReplicas(db);
      await expect(put('two', [image])).rejects.toThrow();
      expect(await libraryTransaction(db)).toBeUndefined();
    } finally { db.close(); }
  });

  it('only uploads once after lost finalize and never forwards cookies or follows redirects', async () => {
    const id = crypto.randomUUID();
    const put_url = 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/stage';
    const api = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      upload_id: id, headers: { 'Content-Type': 'image/png' }, put_url, expires_at: new Date(Date.now() + 60000).toISOString(),
    })).mockImplementationOnce(async () => {
      // Even if the stage expires while awaiting the result, replay the same finalize.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
      throw Error('offline');
    }).mockResolvedValueOnce(Response.json({
      entity_id: image.entity_id, revision: 1, status: 'pending',
    }));
    const put = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', put);
    try {
      const file = new File(['abc'], 'sample.png', { type: 'image/png' });
      const run = upload(file, { source_id: 'sample', source_version: 'one', captured_at: new Date().toISOString(), base_revision: 0 });
      const client = createWebActions({ baseUrl: 'https://local.invalid', fetch: api });
      const signal = new AbortController().signal;
      await expect(run(client, signal)).rejects.toThrow();
      await expect(run(client, signal)).resolves.toMatchObject({ entity_id: image.entity_id });
      expect(put).toHaveBeenCalledTimes(1);
      expect(put.mock.calls[0][1]).toMatchObject({ method: 'PUT', credentials: 'omit', redirect: 'error', body: file });
      expect(JSON.parse(String(api.mock.calls[0][1]?.body)).sha256)
        .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
      expect(api.mock.calls[1][1]?.body).toBe(api.mock.calls[2][1]?.body);
    } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
});

it('requires every contributing source, including cyclic conversation links', async () => {
  const { completeSources } = await import('../src/library/projection');
  const turn = { ...voice, kind: 'turn' as const, source_ids: [note.entity_id] };
  const conversation = { ...note, kind: 'conversation' as const, source_ids: [turn.entity_id] };
  const idea = { ...image, kind: 'idea' as const, source_ids: [turn.entity_id, conversation.entity_id] };
  expect(completeSources([idea, turn, conversation])).toHaveLength(3);
  expect(completeSources([idea, conversation])).toEqual([]);
  expect(completeSources([idea, turn])).toEqual([]);
});

it('requests media, external processing and policy authority independently of secret reads', async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ authenticated: true }));
  const client = createWebActions({ baseUrl: 'https://local.invalid', fetch: request });
  await client.login('example', { media: true, providers: false, candyAdmin: false });
  await client.login('example', { media: false, providers: true, candyAdmin: true });
  await client.login('example', { playbooks: true });
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { code: 'example', allow_secret: false, allow_media: true, allow_providers: false, allow_candy_admin: false },
    { code: 'example', allow_secret: false, allow_media: false, allow_providers: true, allow_candy_admin: true },
    { code: 'example', allow_secret: false, allow_playbooks: true },
  ]);
});

it('cannot attach a late index after a privacy purge or snapshot replacement', async () => {
  const { attachIndex, discardIndex } = await import('../src/library/cache');
  const { buildIndex } = await import('../src/library/offline-search');
  const db = await openReplica(crypto.randomUUID());
  try {
    const snapshot = { ...replaceLibrary(undefined, 'owner', Date.now() + 60000, [voice]),
      offline: { partition: 'restricted', generation: 'one' } };
    const index = await buildIndex([voice], 'restricted', 'one');
    await libraryTransaction(db, () => snapshot);
    expect((await attachIndex(db, index))?.offline?.index).toEqual(index);
    await discardIndex(db);
    expect((await attachIndex(db, index))?.offline).toBeUndefined();
    await libraryTransaction(db, () => ({ ...snapshot, offline: { ...snapshot.offline, generation: 'two' } }));
    expect((await attachIndex(db, index))?.offline?.index).toBeUndefined();
  } finally { db.close(); }
});
