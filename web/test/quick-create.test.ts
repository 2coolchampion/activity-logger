import { expect, it, vi } from 'vitest';
import { prepareSource } from '../src/library/prepareSource';
import type { Client } from '../src/library/client';
import { title } from '../src/library/projection';

const source = { source_id: crypto.randomUUID(), source_version: '1', captured_at: new Date().toISOString(), base_revision: 0 };

it('freezes both revisions for existing text replay', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ status: 'found', revision: 2 }).mockResolvedValueOnce({ revision: 3 })
    .mockRejectedValueOnce(Error('lost response')).mockResolvedValueOnce({ entity_id: source.source_id });
  const send = prepareSource('existing', '', source);
  const client = { invoke } as unknown as Client;
  const { signal } = new AbortController();
  await expect(send(client, signal)).rejects.toThrow('lost response');
  await send(client, signal);
  expect(invoke.mock.calls.map(call => call[0])).toEqual(['entity_get', 'text_read', 'enrichment_retry', 'enrichment_retry']);
  expect(invoke.mock.calls[2]).toEqual(invoke.mock.calls[3]);
  expect(invoke.mock.calls[2][1]).toMatchObject({ base_revision: 2, text_revision: 3 });
});

it('dismissal during lookup prevents further reads or writes', async () => {
  const controller = new AbortController();
  const invoke = vi.fn(async () => {
    controller.abort();
    return { status: 'found', revision: 2 };
  });
  const send = prepareSource('existing', '', source);
  await expect(send({ invoke } as unknown as Client, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(invoke).toHaveBeenCalledOnce();
});

it('keeps generated identifiers out of card titles', () => {
  const item = { entity_id: crypto.randomUUID(), revision: 1, kind: 'text' as const, source_ids: [],
    status: 'ready' as const, source_id: 'quick-' + crypto.randomUUID(), text: 'First line\nSecond' };
  expect(title(item)).toBe('First line');
  expect(title({ ...item, kind: 'image', text: '' })).toBe('image');
});
