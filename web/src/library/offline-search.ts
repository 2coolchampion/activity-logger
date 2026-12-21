import type { LibraryItem } from '@activity-logger/core';
import { completeSources, facets } from './projection';

// Local feature hashing only. Never interpret provider embeddings in this space.
const model = 'canvas-local-terms';
const version = 1;
const dimensions = 384;
const limit = 512;
const concepts = new Map<string, string>();
for (const group of [
  'boat boats ship ferry vessel camac brod', 'river rivers rijeka rijeci',
  'car cars automobile vehicle auto', 'bike bicycle cycling bicikl',
  'travel trip journey vacation holiday putovanje', 'flight airplane plane avion',
  'sea ocean more', 'mountain mountains peak planina', 'forest woods suma',
  'dog dogs puppy canine pas', 'cat cats kitten feline macka',
  'house home dwelling kuca', 'food meal cuisine hrana', 'coffee espresso kava',
  'photo photograph picture image slika', 'music song melody glazba',
  'doctor physician medic', 'work job employment posao', 'meeting conference sastanak',
  'happy joyful glad', 'fast quick rapid', 'purchase buy', 'repair fix',
  'purple violet', 'blue azure indigo', 'red crimson', 'green emerald',
]) {
  const words = group.split(' ');
  for (const word of words) concepts.set(word, words[0]);
}

function norm(values: Float32Array | Int8Array) {
  let sum = 0;
  for (const value of values) sum += value * value;
  return Math.sqrt(sum);
}

function encode(text: string) {
  const vector = new Float32Array(dimensions);
  function add(feature: string, weight: number) {
    let hash = 2166136261;
    for (let i = 0; i < feature.length; i++)
      hash = Math.imul(hash ^ feature.charCodeAt(i), 16777619);
    vector[(hash >>> 0) % dimensions] += hash < 0 ? -weight : weight;
    hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
    vector[(hash >>> 0) % dimensions] += hash < 0 ? -weight : weight;
  }
  const tokens = text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu);
  for (const token of new Set(tokens)) {
    const word = token.slice(0, 64);
    add('w:' + word, 1);
    const concept = concepts.get(word);
    if (concept) add('c:' + concept, 1.6);
    const padded = '^' + word + '$';
    for (let i = 2; i < padded.length; i++) add('g:' + padded.slice(i - 2, i + 1), 0.2);
  }
  const length = norm(vector);
  if (!length) return;
  for (let i = 0; i < dimensions; i++) vector[i] /= length;
  return vector;
}

interface Row {
  id: string;
  revision: number;
  sources: string[];
  sourceRevisions: number[];
  scale: number;
  values: Int8Array;
}

export interface OfflineIndex {
  model: string;
  version: number;
  dimensions: number;
  partition: string;
  generation: string;
  rows: Row[];
  digest: string;
}

function documents(items: LibraryItem[]) {
  const ready = completeSources(items.filter(item => item.status === 'ready' && item.source_ids.length <= 64));
  const revisions = new Map(ready.map(item => [item.entity_id, item.revision]));
  return ready.slice(0, limit).map(item => ({
    id: item.entity_id, revision: item.revision, sources: item.source_ids,
    sourceRevisions: item.source_ids.map(id => revisions.get(id)!),
    text: [...facets(item), item.text.slice(0, 4096)].join(' ').slice(0, 6144),
  }));
}

async function digest(index: OfflineIndex, docs: ReturnType<typeof documents>) {
  const bytes = new TextEncoder().encode(JSON.stringify([
    index.partition, index.generation, model, version, dimensions, docs,
    index.rows.map(row => [row.id, row.revision, row.sources, row.sourceRevisions, row.scale, [...row.values]]),
  ]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildIndex(items: LibraryItem[], partition: string, generation: string, signal?: AbortSignal) {
  const docs = documents(items);
  const rows: Row[] = [];
  for (const [i, { text, ...lineage }] of docs.entries()) {
    if (i && i % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const vector = encode(text);
    if (!vector) continue;
    const scale = Math.max(...vector.map(Math.abs)) / 127;
    rows.push({ ...lineage, scale, values: Int8Array.from(vector, value => Math.round(value / scale)) });
  }
  const index = { model, version, dimensions, partition, generation, rows, digest: '' };
  index.digest = await digest(index, docs);
  return index;
}

export async function validIndex(index: OfflineIndex, items: LibraryItem[], partition: string, generation: string) {
  try {
    return typeof generation === 'string' && generation.length > 0 &&
      index.model === model && index.version === version && index.dimensions === dimensions &&
      index.partition === partition && index.generation === generation &&
      Array.isArray(index.rows) && index.rows.length <= limit &&
      index.rows.every(row => typeof row.id === 'string' && Number.isSafeInteger(row.revision) && row.revision > 0 &&
        row.values instanceof Int8Array && row.values.length === dimensions && row.values.some(value => value !== 0) &&
        Number.isFinite(row.scale) && row.scale > 0 && row.scale <= 1 / 127 &&
        Array.isArray(row.sources) && row.sources.length <= 64 &&
        Array.isArray(row.sourceRevisions) && row.sourceRevisions.length === row.sources.length) &&
      index.digest === await digest(index, documents(items));
  } catch { return false; }
}

export function related(index: OfflineIndex, terms: string, eligible: ReadonlySet<string>) {
  const query = encode(terms);
  if (!query) return [];
  const scores = [];
  for (const { id, values, scale } of index.rows) {
    if (!eligible.has(id)) continue;
    let dot = 0;
    for (let i = 0; i < dimensions; i++) dot += query[i] * values[i] * scale;
    const cosine = dot / (norm(values) * scale);
    if (cosine >= 0.18) scores.push({ id, cosine });
  }
  return scores.sort((a, b) => b.cosine - a.cosine || (a.id < b.id ? -1 : 1)).slice(0, 50).map(row => row.id);
}
