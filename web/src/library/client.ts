import { ActionError, type LibraryItem } from '@activity-logger/core';
import { completeSources } from './projection';
import { createWebActions } from '../v2-actions';

export function libraryClient(signal?: AbortSignal, denied?: (status: number) => void,
  beforeRequest?: () => Promise<void>) {
  return createWebActions({
    baseUrl: location.origin,
    async fetch(url, init) {
      await beforeRequest?.();
      const response = await fetch(url, { ...init, cache: 'no-store', signal, referrerPolicy: 'origin' });
      if (response.status === 401 || response.status === 403) denied?.(response.status);
      return response;
    },
  });
}
export type Client = ReturnType<typeof libraryClient>;

export async function listSources(client: Client) {
  const items: LibraryItem[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    const page = await client.invoke('source_list', { limit: 100, ...(after ? { after } : {}) });
    items.push(...page.items);
    if (!page.next) break;
    if (cursors.has(page.next)) throw Error('Invalid cursor');
    cursors.add(page.next);
    after = page.next;
  } while (after);
  return completeSources(items);
}

export function failure(error: unknown) {
  if (error instanceof ActionError) {
    if (error.status === 409) return 'Conflict. Refresh and check the latest revision, lock and spending limit.';
    if (error.status === 400 || error.status === 422) return 'Check the input format and limits.';
    if (error.status === 403) return 'Permission or provider consent required.';
  }
  return 'Request failed. Check access, connection and budget, then retry.';
}
