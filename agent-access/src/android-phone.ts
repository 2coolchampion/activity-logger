import { sameCheckpoint } from './migration-activation';
import {
  requireAndroidSize,
  androidHeads,
  androidMigration,
  type AndroidOperation,
} from '@activity-logger/core/postgres';
import { z } from 'zod';
import { acceptedChange, tombstone } from './accepted-journal';
import { newOperation, type JournalSession, type JournalRun } from './android-synced-store';
import { ownerId } from './owner-auth';
import { acknowledge, assembleEvent, receiptSchema } from './release-sync-lifecycle';
import { checkpointSchema, digest, maxBodyBytes, parseBatch, parseJson } from './staging-protocol';

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
function error(error: string, status = 409) {
  return reply({ error }, status);
}

function pull({ source, visibility }: JournalSession, query: URLSearchParams, snapshot: boolean) {
  const heads = androidHeads(source);
  function change(op: AndroidOperation) {
    const live = visibility.get(op.note_id);
    if (!live || !op.result_revision) throw Error('Missing projection');
    if ((live.hidden && !live.publicHistory) || op.operation_kind === 'delete')
      return tombstone(op.note_id, op.result_revision);
    const text = !live.protected
      ? op.result_text
      : heads.get(op.note_id)?.result_text === op.result_text
        ? live.text
        : '[REDACTED]';
    if (text !== null) requireAndroidSize(text);
    return acceptedChange(
      { ...op, revision: op.result_revision, text },
      live.protected ? undefined : androidMigration(op, source.batches),
    );
  }
  if (snapshot) {
    const notes = [...heads.values()]
      .filter((op) => !visibility.get(op.note_id)?.hidden)
      .sort((a, b) => (a.note_id < b.note_id ? -1 : 1))
      .map(change);
    return reply({
      notes,
      retired: source.retired.map((r) => tombstone(r.note_id, r.revision)),
      cursor: source.feed.at(-1)?.cursor ?? source.floor?.cursor ?? null,
    });
  }
  const after = query.get('after'),
    limit = Number(query.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error('invalid_limit', 400);
  if (after !== null && !z.uuid().safeParse(after).success) return error('invalid_cursor', 400);
  const position = source.feed.findIndex((f) => f.cursor === after);
  if (position < 0 && after !== (source.floor?.cursor ?? null))
    return after === null || source.operations.some((o) => o.accepted && o.cursor === after)
      ? error('resync_required', 410)
      : error('invalid_cursor', 400);
  const page = source.feed.slice(position + 1, position + 1 + limit);
  const operations = new Map(source.operations.map((op) => [op.sequence, op]));
  const changes = page.map((f) => {
    const op = operations.get(f.sequence);
    if (!op?.accepted || op.cursor !== f.cursor) throw Error('Missing feed entry');
    return change(op);
  });
  return reply({
    changes,
    cursor: page.at(-1)?.cursor ?? after,
    more: source.feed.length > position + 1 + limit,
  });
}

function receipt({ source }: JournalSession, number: number, body: string) {
  const row = source.batches[number - 1];
  if (!row) return error('unexpected_batch');
  const batch = JSON.parse(row.request_body);
  const op = batch.final
    ? source.operations.find((o) => o.operation_id === row.session_id + ':' + batch.sequence)
    : undefined;
  return acknowledge(
    {
      request_body: row.request_body,
      final: Number(batch.final),
      accepted: op?.accepted ?? null,
      deleted_revision: op?.deleted_revision ?? null,
      result_revision: op?.result_revision ?? null,
    },
    number,
    body,
  );
}

async function live(session: JournalSession, id: string, through: number, body: string) {
  const { source, visibility } = session;
  const batch = parseBatch(body, 'live');
  if (!batch) return error('invalid_batch', 400);
  if (batch.number <= through) return error('stage_closed');
  if (batch.number <= source.batches.length) return receipt(session, batch.number, body);
  if (batch.number !== source.batches.length + 1) return error('unexpected_batch');
  const event = await assembleEvent(batch, source.batches.at(-1)?.request_body, async () => {
    const parts: string[] = [];
    for (let i = source.batches.length - 1; i >= 0; i--) {
      const prior = source.batches[i];
      if (!prior) return null;
      const fragment = JSON.parse(prior.request_body);
      if (fragment.sequence !== batch.sequence) break;
      parts.push(fragment.part);
    }
    return { first: batch.number - parts.length, parts: parts.reverse() };
  });
  if (!event) return error('unexpected_batch');
  await session.batch(body, id);
  const note = event.note;
  if (note) {
    const previous = androidHeads(source).get(note.id);
    const expected =
      batch.baseRevision !== undefined
        ? batch.baseRevision
        : (source.operations.findLast(
            (o) =>
              o.note_id === note.id &&
              o.accepted &&
              (o.client === 'migration' || (o.operation_kind === 'create' && o.client.startsWith('agent:'))),
          )?.result_revision ?? null);
    const policy = visibility.get(note.id);
    const retired = previous?.operation_kind === 'delete' ? previous.result_revision : null;
    const accept =
      !retired && !policy?.hidden && !policy?.protected && (previous?.result_revision ?? null) === expected;
    const op = newOperation(source, note.id, id + ':' + note.sequence, note.text ?? '');
    await session.append({
      ...op,
      base_revision: expected,
      accepted: Number(accept),
      result_revision: accept ? (previous?.result_revision ?? 0) + 1 : (previous?.result_revision ?? null),
      result_text: accept ? op.result_text : null,
      cursor: accept ? op.cursor : null,
      accepted_at_ms: accept ? op.accepted_at_ms : null,
      operation_kind: note.text === null ? 'delete' : 'save',
      created_at_ms: note.created,
      edited_at_ms: note.edited,
      capture_zone: note.zone,
      migration_first_batch: note.text === null ? null : note.first,
      migration_last_batch: note.text === null ? null : note.last,
      deleted_revision: retired,
    });
  }
  return receipt(session, batch.number, body);
}

export async function postgresPhone(request: Request, run: JournalRun, code: string) {
  const url = new URL(request.url);
  const bearer = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!bearer || bearer === code) return error('unauthorized', 401);
  if (url.pathname.endsWith('/start')) return error('journal_unavailable');
  const [, id, action] = url.pathname.match(/^\/v1\/journal-staging\/sessions\/([a-f0-9-]+)\/([a-z-]+)$/) ?? [];
  if (!id || !z.uuid().safeParse(id).success) return error('not_found', 404);
  const post = request.method === 'POST';
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return error('batch_size', 413);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBodyBytes) return error('batch_size', 413);
  let body: string;
  try {
    body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return error('invalid_batch', 400);
  }
  const hash = await digest(bearer),
    owner = await ownerId(code);
  return run(async (session) => {
    const { source } = session;
    const { installation, activation, finishes } = source.control;
    const a = activation[0];
    if (
      !installation.some(
        (i) =>
          i.owner === owner &&
          i.session_id === id &&
          i.credential_hash === hash &&
          i.journal === source.journal,
      ) ||
      !a?.active ||
      a.session_id !== id
    )
      return error('unauthorized', 401);
    if (a.original_phone_removed_at_ms !== null) return error('device_removed', 401);
    if (post && action === 'rollback' && source.active && !finishes.length) {
      finishes.push({
        session_id: id,
        state: 'rolled_back',
        through_batch: source.batches.length,
        cursor: source.feed.at(-1)?.cursor ?? source.floor?.cursor ?? a.cursor,
      });
      source.active = false;
    }
    const finish = finishes[0];
    if ((post && action === 'rollback') || (request.method === 'GET' && action === 'finish'))
      return reply(
        finish
          ? { state: finish.state, through: finish.through_batch, cursor: finish.cursor }
          : { state: 'open' },
      );
    if (post && action === 'reconcile') {
      const checked = receiptSchema.safeParse(body.length <= 256 ? parseJson(body) : null);
      if (!checked.success) return error('invalid_receipt', 400);
      const { number, digest: expected } = checked.data;
      if (!finish || number <= a.through_batch) return error('finish_conflict');
      if (number > finish.through_batch) return reply({ committed: false });
      const stored = source.batches[number - 1];
      if (!stored || (await digest(stored.request_body)) !== expected) return error('different_retry');
      return receipt(session, number, stored.request_body);
    }
    if (post && action === 'cancel') return error('finish_conflict');
    if (!source.active || finish)
      return action === 'changes' || action === 'snapshot' ? error('not_found', 404) : error('stage_closed');
    if (post && action === 'live-batches') return live(session, id, a.through_batch, body);
    if (action === 'activation' && (post || request.method === 'GET')) {
      const state = { through: a.through_batch, sequence: a.through_event, manifest: a.manifest };
      if (post) {
        const parsed = checkpointSchema.safeParse(parseJson(body));
        if (!parsed.success) return error('invalid_checkpoint', 400);
        if (!sameCheckpoint(state, parsed.data)) return error('activation_conflict');
      }
      return reply({ ...state, state: 'active', cursor: a.cursor });
    }
    if (request.method === 'GET' && (action === 'changes' || action === 'snapshot'))
      return pull(session, url.searchParams, action === 'snapshot');
    return error('not_found', 404);
  });
}
