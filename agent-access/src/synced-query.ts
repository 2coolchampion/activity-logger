import { Temporal } from '@js-temporal/polyfill';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { migrationNoteId } from './fixture-journal';
import {
  approvalPath, createSyncedNote, editSyncedNote, makeRequest, pageExecution, readExecution, startExecution,
  type Connection, type Scope, type SyncedJournal,
} from './synced-query-store';

const maxNoteUtf8Bytes = 512 * 1024;
const textEncoder = new TextEncoder();
const localDate = z.iso.date();
const timestamp = z.iso.datetime({ offset: true }).refine((value) => !/\.\d{4}/.test(value));
const bound = z.union([localDate, timestamp]);
const id = z.uuid();
const ref = z.string().regex(/^[a-f0-9]{12}$/);
const metadataOption = z.boolean().optional().describe('Include exact created and edited timestamps and the capture zone.');

export function createSyncedQueryServer(
  journal: SyncedJournal,
  origin: string,
  owner: string,
  connection: Connection,
  credentialExpiresAtMs: number | null,
  permissions: { canRead?: boolean; canWrite?: boolean } = { canRead: true, canWrite: false },
) {
  const server = new McpServer({ name: 'activity-logger', version: '0.1.0' });
  const canRead = permissions.canRead ?? true;
  const canWrite = permissions.canWrite ?? false;

  if (canRead) {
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
        ...(canWrite ? { note_id: item.note_id, revision: item.result_revision } : {}),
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
          return {
            ref: item.ref,
            ...(canWrite ? { note_id: item.note_id, revision: item.result_revision } : {}),
            text: item.text,
            ...(include_metadata ? metadata(item) : {}),
          };
        }),
      });
    });
  }

  if (canWrite) {
    server.registerTool('create_synced_note', {
      description: 'Create a new plain-text note in the active synced journal. Retries with the same operation_id return the same note without creating duplicates.',
      inputSchema: z.strictObject({
        text: z.string().min(1).describe('Non-empty plain-text note body (up to 512 KiB UTF-8).'),
        operation_id: id.describe('Client-generated UUID used to deduplicate retries.'),
        created_at: timestamp.optional().describe('Optional RFC 3339 client source timestamp with offset.'),
        capture_zone: z.string().max(100).optional().describe('Optional IANA time zone (defaults to UTC).'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ text, operation_id, created_at, capture_zone }) => {
      if (!text.trim()) return error('Note text must not be blank.');
      if (textEncoder.encode(text).length > maxNoteUtf8Bytes) {
        return error('Note text exceeds the 512 KiB size limit.');
      }
      const zone = normalizeZone(capture_zone ?? 'UTC');
      if (!zone) return error('Use a valid IANA time zone such as Europe/Zagreb or UTC.');
      let sourceCreatedAtMs: number | null = null;
      if (created_at !== undefined) {
        const parsed = Date.parse(created_at);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return error('Use a valid RFC 3339 timestamp with offset for created_at.');
        }
        sourceCreatedAtMs = parsed;
      }
      const outcome = await createSyncedNote(journal, connection, {
        operationId: operation_id,
        text,
        sourceCreatedAtMs,
        captureZone: zone,
      });
      if (outcome.status === 'inactive') return error('The synced journal is not active.');
      if (outcome.status === 'conflict') return error('operation_id was already used for a different request.');
      const { note } = outcome;
      return result({
        note_id: note.note_id,
        revision: note.result_revision,
        cursor: note.cursor,
        created_at: new Date(note.created_at_ms).toISOString(),
        accepted_at: new Date(note.accepted_at_ms).toISOString(),
        source_created_at: note.source_created_at_ms === null ? null : new Date(note.source_created_at_ms).toISOString(),
        capture_zone: note.capture_zone,
        provenance: {
          connection_id: note.created_by_connection,
          client_name: note.created_by_client,
          label: note.created_by_label,
        },
      });
    });

    server.registerTool('edit_synced_note', {
      description: 'Edit an existing plain-text note in the active synced journal using optimistic concurrency (base_revision). Retries with the same operation_id return the same outcome without duplicate revisions.',
      inputSchema: z.strictObject({
        note_id: z.string().regex(migrationNoteId).describe('Identifier of the note to edit.'),
        base_revision: z.int().positive().describe('Current accepted revision of the note that this edit is based on (integer >= 1).'),
        text: z.string().min(1).describe('Updated non-empty plain-text note body (up to 512 KiB UTF-8).'),
        operation_id: id.describe('Client-generated UUID used to deduplicate retries.'),
        edited_at: timestamp.optional().describe('Optional RFC 3339 client source timestamp with offset.'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ note_id, base_revision, text, operation_id, edited_at }) => {
      if (!text.trim()) return error('Note text must not be blank.');
      if (textEncoder.encode(text).length > maxNoteUtf8Bytes) {
        return error('Note text exceeds the 512 KiB size limit.');
      }
      let sourceEditedAtMs: number | null = null;
      if (edited_at !== undefined) {
        const parsed = Date.parse(edited_at);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return error('Use a valid RFC 3339 timestamp with offset for edited_at.');
        }
        sourceEditedAtMs = parsed;
      }
      const outcome = await editSyncedNote(journal, connection, {
        noteId: note_id,
        baseRevision: base_revision,
        text,
        operationId: operation_id,
        sourceEditedAtMs,
      });
      if (outcome.status === 'inactive') return error('The synced journal is not active.');
      if (outcome.status === 'not_found') return error('Note not found.');
      if (outcome.status === 'operation_conflict') return error('operation_id was already used for a different request.');
      if (outcome.status === 'retired') {
        return result({
          status: 'retired',
          note_id: outcome.note_id,
          deleted_revision: outcome.deleted_revision,
        });
      }
      if (outcome.status === 'conflict') {
        return result({
          status: 'conflict',
          note_id: outcome.note_id,
          current_revision: outcome.current_revision,
          current_text: outcome.current_text,
        });
      }
      const { note } = outcome;
      return result({
        status: 'edited',
        note_id: note.note_id,
        base_revision: note.base_revision,
        revision: note.result_revision,
        cursor: note.cursor,
        edited_at: new Date(note.edited_at_ms).toISOString(),
        accepted_at: new Date(note.accepted_at_ms).toISOString(),
        source_edited_at: note.source_created_at_ms === null ? null : new Date(note.source_created_at_ms).toISOString(),
        provenance: {
          connection_id: note.created_by_connection,
          client_name: note.created_by_client,
          label: note.created_by_label,
        },
      });
    });
  }

  return server;
}

function normalizeZone(zone: string): string | null {
  try {
    if (!/^[a-z][a-z0-9_+./-]*$/i.test(zone)) return null;
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone);
    return zone;
  } catch {
    return null;
  }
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
