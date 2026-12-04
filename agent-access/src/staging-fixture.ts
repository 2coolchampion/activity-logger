import { z } from 'zod';
import access from './index';

// Only the separate staging fixture entry point mounts these routes or receives the STAGE binding.
type Env = Parameters<typeof access.fetch>[1] & { STAGE: D1Database; MIGRATION_STAGE_KEY?: string };
const prefix = '/v1/staging-fixture';
const keyPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxPartLength = 16 * 1024;
const maxBodyBytes = 128 * 1024;
const encoder = new TextEncoder();
const batchSchema = z.strictObject({
  number: z.int().positive(),
  sequence: z.int().positive(),
  noteId: z.string().regex(idPattern),
  offset: z.int().nonnegative(),
  part: z.string().min(1).max(maxPartLength).nullable(),
  final: z.boolean(),
}).refine((value) => value.part !== null || (value.final && value.offset === 0));

export default {
  async fetch(request, env, ctx) {
    const { pathname, searchParams, origin } = new URL(request.url);
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return access.fetch(request, env, ctx);
    const key = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const expectedKey = env.MIGRATION_STAGE_KEY ?? '';
    if (origin !== env.PUBLIC_ORIGIN || !key || !keyPattern.test(expectedKey) ||
      !crypto.subtle.timingSafeEqual(encoder.encode(key), encoder.encode(expectedKey))) {
      return reply({ error: 'unauthorized' }, 401);
    }
    if (pathname === prefix && request.method === 'GET') return reply({ protocol: 'staged-text-v1' });
    const [session, operation, extra] = pathname.slice(prefix.length + 1).split('/');
    if (extra !== undefined || !z.uuid().safeParse(session).success) return reply({ error: 'not_found' }, 404);
    if (operation === 'batches' && request.method === 'POST') return writeBatch(env.STAGE, session, request);
    if (operation === 'checkpoint' && request.method === 'GET') {
      const through = searchParams.get('through');
      if (through === null || !/^\d+$/.test(through) || !Number.isSafeInteger(Number(through))) {
        return reply({ error: 'invalid_checkpoint' }, 400);
      }
      return readCheckpoint(env.STAGE, session, Number(through));
    }
    return reply({ error: 'not_found' }, 404);
  },
} satisfies ExportedHandler<Env>;

async function writeBatch(db: D1Database, session: string, request: Request) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return reply({ error: 'batch_size' }, 413);
  const body = await request.text();
  if (encoder.encode(body).length > maxBodyBytes) return reply({ error: 'batch_size' }, 413);
  let input: unknown;
  try { input = JSON.parse(body); } catch { return reply({ error: 'invalid_batch' }, 400); }
  const batch = batchSchema.safeParse(input);
  if (!batch.success) return reply({ error: 'invalid_batch' }, 400);
  const number = batch.data.number;
  // Insertion and lookup share one D1 transaction. Lost replies replay the precise recorded body.
  const [, stored] = await db.batch<{ request_body: string }>([
    db.prepare(`INSERT INTO staged_text_batches (session_id, batch_number, request_body)
      SELECT ?1, ?2, ?3 WHERE ?2 = coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0) + 1
      ON CONFLICT (session_id, batch_number) DO NOTHING`).bind(session, number, body),
    db.prepare('SELECT request_body FROM staged_text_batches WHERE session_id = ? AND batch_number = ?').bind(session, number),
  ]);
  const saved = stored.results[0];
  if (!saved) return reply({ error: 'unexpected_batch' }, 409);
  if (saved.request_body !== body) return reply({ error: 'different_retry' }, 409);
  return reply({ acknowledged: number });
}

async function readCheckpoint(db: D1Database, session: string, through: number) {
  const invalid = () => reply({ error: 'inconsistent_stage' }, 409);
  const latest = new Map<string, string | null>();
  const parts: string[] = [];
  let currentId: string | undefined;
  let offset = 0;
  let sequence = 0;
  let number = 0;
  // The committed prefix is immutable. Page it to keep each D1 response bounded with long histories.
  while (number < through) {
    const { results } = await db.prepare(`SELECT batch_number, request_body FROM staged_text_batches
      WHERE session_id = ? AND batch_number > ? AND batch_number <= ? ORDER BY batch_number LIMIT 16`)
      .bind(session, number, through).all<{ batch_number: number; request_body: string }>();
    if (!results.length) return invalid();
    for (const row of results) {
      let input: unknown;
      try { input = JSON.parse(row.request_body); } catch { return invalid(); }
      const parsed = batchSchema.safeParse(input);
      if (!parsed.success) return invalid();
      const batch = parsed.data;
      if (row.batch_number !== ++number || batch.number !== number || batch.sequence !== sequence + 1 ||
          batch.offset !== offset || (currentId !== undefined && currentId !== batch.noteId)) return invalid();
      if (batch.part !== null) parts.push(batch.part);
      if (!batch.final) {
        currentId = batch.noteId;
        offset += batch.part!.length;
        continue;
      }
      const payload = batch.part === null ? null : parts.join('');
      if (payload !== null) {
        try { if (JSON.parse(payload)?.id !== batch.noteId) return invalid(); } catch { return invalid(); }
      }
      latest.set(batch.noteId, payload);
      parts.length = 0;
      currentId = undefined;
      offset = 0;
      sequence++;
    }
  }
  if (currentId !== undefined) return invalid();
  const lines = await Promise.all([...latest.keys()].sort().map(async (id) => {
    const note = latest.get(id)!;
    return note === null ? `deleted ${id}\n` : `note ${id} ${await digest(note)}\n`;
  }));
  return reply({ through, sequence, manifest: await digest(`staged-text-v1\n${lines.join('')}`) });
}

async function digest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
