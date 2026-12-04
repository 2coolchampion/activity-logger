import { z } from 'zod';
import { legacyCopiesOpen, legacySharingSuspendedMessage, legacyState } from './legacy-copy-cutover';

const sharedId = z.string().regex(/^phone-[A-Za-z0-9_-]{1,128}$/);
const timestamp = z.number().int().min(0).max(253402300799999);
const encoder = new TextEncoder();
const maxBodyBytes = 4 * 1024 * 1024;
const sharePageSize = 50;
const noteInput = z.strictObject({
  id: sharedId,
  created_at_ms: timestamp,
  capture_zone: z.string().min(1).max(128),
  edited_at_ms: timestamp.nullable(),
  legacy_saved_at_ms: timestamp.nullable(),
  body: z.string().refine((text) => text.trim() && !text.includes('\0') && encoder.encode(text).length <= 524288),
}).refine((note) => note.edited_at_ms === null || note.legacy_saved_at_ms === null);
const batchInput = z.strictObject({ notes: z.array(noteInput).min(1).max(25) })
  .refine(({ notes }) => new Set(notes.map((note) => note.id)).size === notes.length);
const headers = { 'Cache-Control': 'no-store' };

export async function manageShares(request: Request, url: URL, db: D1Database, fixture: boolean) {
  if (url.pathname !== '/sharing/notes') {
    const id = sharedId.safeParse(url.pathname.slice('/sharing/notes/'.length));
    if (!id.success) return new Response('Shared note not found.', { status: 404, headers });
    if (request.method !== 'DELETE') return new Response(null, { status: 405, headers });
    await db.prepare('DELETE FROM shared_notes WHERE id = ?').bind(id.data).run();
    return new Response(null, { status: 204, headers });
  }

  if (request.method === 'GET') {
    const after = url.searchParams.get('after');
    if (after !== null && !sharedId.safeParse(after).success) {
      return new Response('Invalid continuation.', { status: 400, headers });
    }
    const { results } = await db.prepare(`
      SELECT id, created_at_ms, substr(body, 1, 200) AS preview
      FROM shared_notes WHERE id >= 'phone-' AND id < 'phone.' AND id > ?
      ORDER BY id LIMIT ?
    `).bind(after ?? '', sharePageSize + 1).all<{ id: string; created_at_ms: number; preview: string }>();
    const notes = results.slice(0, sharePageSize);
    return Response.json({ notes, next: results.length > sharePageSize ? notes.at(-1)?.id : null }, { headers });
  }

  if (request.method !== 'PUT') return new Response(null, { status: 405, headers });
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return new Response('Expected JSON.', { status: 415, headers });
  }
  const body = await readBody(request);
  if (body === null) return new Response('Share fewer notes at a time.', { status: 413, headers });
  let input: unknown;
  try { input = JSON.parse(body); }
  catch { return new Response('Invalid share request.', { status: 400, headers }); }
  const parsed = batchInput.safeParse(input);
  if (!parsed.success) return new Response('One or more selected notes could not be shared.', { status: 400, headers });

  const values = fixture ? `SELECT ?, ?, ?, ?, ?, ? WHERE ${legacyCopiesOpen}` : 'VALUES (?, ?, ?, ?, ?, ?)';
  const upsert = db.prepare(`
    INSERT INTO shared_notes (id, created_at_ms, capture_zone, edited_at_ms, legacy_saved_at_ms, body)
    ${values}
    ON CONFLICT(id) DO UPDATE SET created_at_ms = excluded.created_at_ms, capture_zone = excluded.capture_zone,
      edited_at_ms = excluded.edited_at_ms, legacy_saved_at_ms = excluded.legacy_saved_at_ms, body = excluded.body
  `);
  const updates = parsed.data.notes.map((note) => upsert.bind(
    note.id, note.created_at_ms, note.capture_zone, note.edited_at_ms, note.legacy_saved_at_ms, note.body,
  ));
  if (fixture) {
    // The entire upload body is validated before entering the same transaction
    // that checks and applies the legacy publication boundary.
    const [state] = await db.batch<{ suspended: number }>([legacyState(db), ...updates]);
    if (state.results[0].suspended) return new Response(legacySharingSuspendedMessage, { status: 403, headers });
  } else {
    await db.batch(updates);
  }
  return new Response(null, { status: 204, headers });
}

async function readBody(request: Request) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return parts.join('') + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}
