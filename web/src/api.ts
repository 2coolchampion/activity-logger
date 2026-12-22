import type { BlobMetadata, GraphEdge, GraphEntity, GraphEntityDetail, LinkedGraphEntity } from '@activity-logger/core';
import type { CreateEntity, EntityPatch, ListOptions } from '@activity-logger/server';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.code ?? 'http_error', data.error);
  return data;
}

function json(method: string, body: object) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

const entity = (id: string) => 'entities/' + encodeURIComponent(id);
type Deleted = { deleted: true; id: string };
type Saved = Pick<GraphEntity, 'plain_text' | 'revision' | 'updated_at'> & { entity_id: string };

export async function listEntities({ recent, roots, q, limit }: ListOptions = {}) {
  const params = new URLSearchParams();
  if (recent) params.set('recent', '1');
  if (roots) params.set('roots', '1');
  if (q) params.set('q', q);
  if (limit !== undefined) params.set('limit', String(limit));
  return (await request<{ entities: GraphEntity[] }>('entities' + (params.size ? '?' + params : ''))).entities;
}

export const createEntity = (input: CreateEntity) => request<GraphEntity>('entities', json('POST', input));
export const getEntity = (id: string) => request<GraphEntityDetail>(entity(id));
export const patchEntity = (id: string, patch: EntityPatch) => request<GraphEntity>(entity(id), json('PATCH', patch));
export const deleteEntity = (id: string) => request<Deleted>(entity(id), { method: 'DELETE' });
export const updateEntityText = (id: string, plain_text: string, expected_revision?: number) =>
  request<Saved>(entity(id) + '/text', json('PUT', { plain_text, expected_revision }));

export const createEdge = (source_id: string, target_id: string, relation?: string) =>
  request<GraphEdge>('edges', json('POST', { source_id, target_id, relation }));
export const deleteEdge = (id: string) => request<Deleted>('edges/' + encodeURIComponent(id), { method: 'DELETE' });
export const getChildren = async (id: string) =>
  (await request<{ edges: LinkedGraphEntity[] }>(entity(id) + '/children')).edges;
export const getBacklinks = async (id: string) =>
  (await request<{ edges: LinkedGraphEntity[] }>(entity(id) + '/backlinks')).edges;

export const uploadBlob = (id: string, data: Blob, filename: string, mime = data.type) =>
  request<{ entity_id: string; blob: BlobMetadata }>(entity(id) + '/blob', {
    method: 'POST', body: data,
    headers: { 'Content-Type': mime || 'application/octet-stream', 'X-Blob-Name': encodeURIComponent(filename) },
  });
export const deleteBlob = (id: string) =>
  request<{ entity_id: string; blob: null }>(entity(id) + '/blob', { method: 'DELETE' });
