import { Temporal } from '@js-temporal/polyfill';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  approvalPath, makeRequest, pageExecution, readExecution, startExecution, type Connection, type Scope, type SyncedJournal,
} from './synced-query-store';

const localDate = z.iso.date();
const timestamp = z.iso.datetime({ offset: true }).refine((value) => !/\.\d{4}/.test(value));
const bound = z.union([localDate, timestamp]);
const id = z.uuid();
const ref = z.string().regex(/^[a-f0-9]{12}$/);
const metadataOption = z.boolean().optional().describe('Include exact created and edited timestamps and the capture zone.');

export function createSyncedQueryServer(
  journal: SyncedJournal, origin: string, owner: string, connection: Connection, credentialExpiresAtMs: number | null,
) {
  const server = new McpServer({ name: 'activity-logger', version: '0.1.0' });

  server.registerTool('request_synced_notes', {
    description: 'Request a synced-text query. If the owner has granted access, use execution_id to list results. Otherwise present approval_url so the owner can decide in a browser.',
    inputSchema: z.strictObject({
      from: bound.describe('Inclusive local YYYY-MM-DD or inclusive RFC 3339 timestamp with offset.'),
      to: bound.describe('Inclusive local YYYY-MM-DD or exclusive RFC 3339 timestamp with offset. Use the same format as from.'),
      time_zone: z.string().max(100).describe('IANA time zone, such as Europe/Zagreb or UTC.'),
      time_field: z.enum(['created_at', 'edited_at']).optional().describe('created_at by default. edited_at uses recorded edits only.'),
    }),
  }, async (input) => {
    const scope = normalizeScope(input);
    if (!scope) return error('Use an IANA time zone and two ordered bounds in the same format.');
    const { id: executionId, status } = await makeRequest(journal, owner, connection, scope, credentialExpiresAtMs);
    return result({
      status, execution_id: executionId,
      ...(status === 'pending' ? { approval_url: `${origin}${approvalPath}${executionId}` } : {}),
    });
  });

  server.registerTool('list_synced_notes', {
    description: 'Start or retry an approved query, list compact results, or continue with its exact next_cursor. Pending and denied requests return only their status.',
    inputSchema: z.strictObject({
      execution_id: id,
      cursor: z.string().regex(/^[a-f0-9]{32}$/).optional(),
      limit: z.int().min(1).max(50).optional().describe('Maximum matches to return. Defaults to 10.'),
      include_metadata: metadataOption,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ execution_id, cursor, limit = 10, include_metadata = false }) => {
    if (!cursor) await startExecution(journal, owner, connection, execution_id, Date.now());
    const { request, items } = await pageExecution(journal, owner, connection, execution_id, Date.now(), cursor, limit);
    if (!request) return error('This query or cursor is unavailable. Start a fresh request to check authorization.');
    if (request.status !== 'executed') return result({ status: request.status });
    const page = items.slice(0, limit);
    const notes = page.map((item) => ({
      ref: item.ref,
      date: Temporal.Instant.fromEpochMilliseconds(item.date_at_ms)
        .toZonedDateTimeISO(request.time_zone).toPlainDate().toString(),
      preview: item.preview,
      ...(include_metadata ? metadata(item) : {}),
    }));
    return result({
      status: 'approved', notes, next_cursor: items.length > limit ? page.at(-1)?.cursor : null,
    });
  });

  server.registerTool('get_synced_notes', {
    description: 'Read complete text by reference from this approved query. A batch requires every reference to be available in the query.',
    inputSchema: z.strictObject({
      execution_id: id,
      refs: z.array(ref).min(1).max(10).refine((refs) => new Set(refs).size === refs.length),
      include_metadata: metadataOption,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ execution_id, refs, include_metadata = false }) => {
    const notes = await readExecution(journal, owner, connection, execution_id, Date.now(), refs);
    if (notes.size !== refs.length) return error('At least one reference is unavailable for this query.');
    return result({
      notes: refs.map((itemRef) => {
        const item = notes.get(itemRef)!;
        return { ref: item.ref, text: item.text, ...(include_metadata ? metadata(item) : {}) };
      }),
    });
  });

  return server;
}

function normalizeScope(input: { from: string; to: string; time_zone: string; time_field?: Scope['field'] }): Scope | null {
  try {
    const zone = input.time_zone;
    // Temporal also accepts offset identifiers. Require a named time zone.
    if (!/^[a-z][a-z0-9_+./-]*$/i.test(zone)) return null;
    const fromDate = localDate.safeParse(input.from).success;
    const toDate = localDate.safeParse(input.to).success;
    if (fromDate !== toDate) return null;
    let start: Temporal.ZonedDateTime;
    let end: Temporal.ZonedDateTime;
    if (fromDate) {
      start = Temporal.PlainDate.from(input.from).toZonedDateTime(zone);
      end = Temporal.PlainDate.from(input.to).add({ days: 1 }).toZonedDateTime(zone);
    } else {
      start = Temporal.Instant.from(input.from).toZonedDateTimeISO(zone);
      end = Temporal.Instant.from(input.to).toZonedDateTimeISO(zone);
    }
    const fromMs = start.epochMilliseconds;
    const toMs = end.epochMilliseconds;
    if (fromMs >= toMs) return null;
    return {
      field: input.time_field ?? 'created_at',
      zone,
      fromMs,
      toMs,
      fromDisplay: fromDate ? input.from : start.toString({ timeZoneName: 'never' }),
      toDisplay: toDate ? input.to : end.toString({ timeZoneName: 'never' }),
      wholeDays: fromDate,
    };
  } catch {
    return null;
  }
}

function metadata(note: { created_at_ms: number | null; edited_at_ms: number | null; capture_zone: string | null }) {
  return {
    created_at: note.created_at_ms === null ? null : new Date(note.created_at_ms).toISOString(),
    edited_at: note.edited_at_ms === null ? null : new Date(note.edited_at_ms).toISOString(),
    capture_zone: note.capture_zone,
  };
}

function result(value: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function error(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}
