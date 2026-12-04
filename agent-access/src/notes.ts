import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { legacyCopiesOpen, legacySharingSuspendedMessage, readLegacyCopies } from './legacy-copy-cutover';

const noteId = z.string().regex(/^[A-Za-z0-9_-]{1,134}$/);
const offsetTimestamp = z.iso.datetime({ offset: true })
  .refine((value) => !/\.\d{4}/.test(value) && Number.isFinite(Date.parse(value)));
const timeField = z.enum(['created_at', 'edited_at']);
const pageCursor = z.tuple([timeField, z.number().int(), z.number().int(), z.number().int(), noteId]);
const pageInput = z.strictObject({
  from: offsetTimestamp.describe('Inclusive RFC 3339 timestamp with a UTC offset and up to millisecond precision.'),
  to: offsetTimestamp.describe('Exclusive RFC 3339 timestamp with a UTC offset and up to millisecond precision.'),
  time_field: timeField.optional().describe('created_at by default. edited_at uses recorded content edits.'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum matches to return. Defaults to 15.'),
  cursor: z.string().max(512).optional().describe('Continuation from a previous call with the same time range and field.'),
});

type SharedNote = {
  id: string;
  created_at_ms: number;
  capture_zone: string;
  edited_at_ms: number | null;
  legacy_saved_at_ms: number | null;
};

const metadataColumns = 'id, created_at_ms, capture_zone, edited_at_ms, legacy_saved_at_ms';

export function createNotesServer(db: D1Database, fixture: boolean) {
  const server = new McpServer({ name: 'activity-logger', version: '0.1.0' });
  const annotations = { readOnlyHint: true, openWorldHint: false };
  const visible = fixture ? `AND ${legacyCopiesOpen}` : '';

  server.registerTool('list_shared_notes', {
    description: 'List shared Activity Logger text notes in a date and time range. Returns IDs, timestamps, and previews.',
    inputSchema: pageInput,
    annotations,
  }, async ({ from, to, time_field = 'created_at', limit = 15, cursor }) => {
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (start >= end) return toolError('The from timestamp must be earlier than to.');

    const column = time_field === 'created_at' ? 'created_at_ms' : 'edited_at_ms';
    let pageAt = end;
    let pageId = '';
    if (cursor) {
      try {
        const [field, cursorStart, cursorEnd, cursorAt, cursorId] = pageCursor.parse(JSON.parse(atob(cursor)));
        if (field !== time_field || cursorStart !== start || cursorEnd !== end || cursorAt < start || cursorAt >= end) {
          return toolError('This cursor belongs to a different time range or field.');
        }
        pageAt = cursorAt;
        pageId = cursorId;
      } catch {
        return toolError('Use a cursor returned by list_shared_notes.');
      }
    }

    const statement = db.prepare(`
      SELECT ${metadataColumns}, substr(body, 1, 200) AS preview, ${column} AS sort_at
      FROM shared_notes
      WHERE ${column} >= ? AND ${column} < ?
        AND (${column} < ? OR (${column} = ? AND id < ?))
        ${visible}
      ORDER BY ${column} DESC, id DESC
      LIMIT ?
    `).bind(start, end, pageAt, pageAt, pageId, limit + 1);
    const results = await readLegacyCopies<SharedNote & { preview: string; sort_at: number }>(db, statement, fixture);
    if (results === null) return toolError(legacySharingSuspendedMessage);
    const page = results.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = results.length > limit && last
      ? btoa(JSON.stringify([time_field, start, end, last.sort_at, last.id]))
      : null;

    return toolResult({
      time_field,
      notes: page.map(({ preview, ...note }) => ({ ...metadata(note), preview })),
      next_cursor: nextCursor,
    });
  });

  server.registerTool('get_shared_note', {
    description: 'Read one shared Activity Logger text note by ID. Long notes are returned in chunks.',
    inputSchema: z.strictObject({
      note_id: noteId.describe('ID returned by list_shared_notes.'),
      offset: z.number().int().min(0).max(524288).optional()
        .describe('Zero-based Unicode code-point offset. Pass next_offset to continue.'),
    }),
    annotations,
  }, async ({ note_id, offset = 0 }) => {
    const chunkSize = 4000;
    const statement = db.prepare(`
      SELECT ${metadataColumns}, substr(body, ?, ?) AS text, length(body) AS text_length
      FROM shared_notes WHERE id = ? ${visible}
    `).bind(offset + 1, chunkSize, note_id);
    const results = await readLegacyCopies<SharedNote & { text: string; text_length: number }>(db, statement, fixture);
    if (results === null) return toolError(legacySharingSuspendedMessage);
    const note = results[0];
    if (!note) return toolError('Shared note not found.');
    if (offset > note.text_length) return toolError('The offset is past the end of the note.');

    return toolResult({
      note: { ...metadata(note), text: note.text },
      next_offset: offset + chunkSize < note.text_length ? offset + chunkSize : null,
    });
  });

  return server;
}

function metadata(note: SharedNote) {
  return {
    id: note.id,
    created_at: new Date(note.created_at_ms).toISOString(),
    capture_zone: note.capture_zone,
    edited_at: note.edited_at_ms === null ? null : new Date(note.edited_at_ms).toISOString(),
    legacy_saved_at: note.legacy_saved_at_ms === null ? null : new Date(note.legacy_saved_at_ms).toISOString(),
  };
}

function toolResult(structuredContent: Record<string, unknown>) {
  return {
    structuredContent,
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
  };
}

function toolError(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}
