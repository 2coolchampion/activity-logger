import { expect, it } from 'vitest';
import type { LibraryItem } from '@activity-logger/core';
import { buildIndex, validIndex, related } from '../src/library/offline-search';

const source = (text: string): LibraryItem => ({
  entity_id: crypto.randomUUID(), kind: 'voice', revision: 2, source_ids: [], text, status: 'ready',
});
const boat = source('Čamac na rijeci');
const image = { ...source(''), kind: 'image' as const, visual: {
  style: 'automobile', composition: 'radial', palette: ['violet'],
} };
const items = [source('bread recipe'), boat, image];
const ids = new Set(items.map(item => item.entity_id));

it('matches unseen words against persisted transcripts and tags within eligible candidates', async () => {
  const index = structuredClone(await buildIndex(items, 'session', 'generation'));
  expect(await validIndex(index, items, 'session', 'generation')).toBe(true);
  expect(index.rows[0].values).toBeInstanceOf(Int8Array);
  expect(index.rows[0].scale).toBeGreaterThan(0);
  expect(related(index, 'boat', ids)).toEqual([boat.entity_id]);
  expect(related(index, 'car', ids)).toEqual([image.entity_id]);
  expect(related(index, 'boat', new Set([image.entity_id]))).toEqual([]);
});

it('rejects cross-session, stale, corrupt and incompatible rows', async () => {
  const index = await buildIndex(items, 'owner', 'generation');
  expect(await validIndex(index, items, 'other', 'generation')).toBe(false);
  expect(await validIndex(index, items, 'owner', 'next')).toBe(false);
  expect(await validIndex(index, [items[0], { ...boat, revision: 3 }, image], 'owner', 'generation')).toBe(false);
  expect(await validIndex(index, [items[0], boat, { ...image, visual: undefined }], 'owner', 'generation')).toBe(false);
  for (const change of [{ dimensions: 512 }, { version: 2 }, { model: 'provider' }, { rows: [null] }])
    expect(await validIndex({ ...index, ...change } as typeof index, items, 'owner', 'generation')).toBe(false);
  index.rows[0].values[0]++;
  expect(await validIndex(index, items, 'owner', 'generation')).toBe(false);
});

it('bounds storage and skips unavailable sources and derivatives', async () => {
  const idea = { ...source('boat'), kind: 'idea' as const, source_ids: [boat.entity_id] };
  const docs = [{ ...boat, status: 'failed' as const }, idea, ...Array.from({ length: 520 }, () => source('test'))];
  const index = await buildIndex(docs, 'owner', 'generation');
  expect(index.rows).toHaveLength(512);
  expect(index.rows.some(row => row.id === idea.entity_id || row.id === boat.entity_id)).toBe(false);
});

it('keeps query ranking independent of unrelated saved cards', async () => {
  const car = source('Automobile');
  const docs = [source('Bread recipe'), boat, car, source('Garden')];
  const index = await buildIndex(docs, 'owner', 'generation');
  const eligible = new Set(docs.map(item => item.entity_id));
  expect(related(index, 'boat', eligible)).toEqual([boat.entity_id]);
  expect(related(index, 'vessel', eligible)).toEqual([boat.entity_id]);
  expect(related(index, 'car', eligible)).toEqual([car.entity_id]);
  expect(index.rows.every(row => row.values.some(value => value < 0))).toBe(true);
});
