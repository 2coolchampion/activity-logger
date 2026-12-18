import type { Client } from './client';
import { upload, type Source } from './upload';

export async function lookupRevisions(client: Client, entity_id: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const entity = await client.invoke('entity_get', { entity_id });
  signal.throwIfAborted();
  if (entity.status !== 'found') throw Error('Unavailable');
  const text = await client.invoke('text_read', { entity_id, streamer_mode: true });
  signal.throwIfAborted();
  return { base_revision: entity.revision, text_revision: text.revision };
}

export type Revisions = Awaited<ReturnType<typeof lookupRevisions>>;

export function prepareSource(kind: string, text: string, source: Source, file?: File, reviewed?: Revisions) {
  const operation_id = crypto.randomUUID();
  let revisions = reviewed;
  switch (kind) {
    case 'existing': return async (client: Client, signal: AbortSignal) => {
      const entity_id = source.source_id;
      revisions ??= await lookupRevisions(client, entity_id, signal);
      signal.throwIfAborted();
      return client.invoke('enrichment_retry', { entity_id, operation_id, ...revisions });
    };
    case 'media': return upload(file!, source);
    case 'conversation': {
      const turns = JSON.parse(text);
      return (client: Client) => client.invoke('import_chat', { ...source, operation_id, turns });
    }
    default: return (client: Client) => client.invoke('import_text', { ...source, text, operation_id });
  }
}
