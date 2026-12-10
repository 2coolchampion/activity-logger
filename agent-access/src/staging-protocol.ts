import { z } from 'zod';
import { migrationNoteId } from './fixture-journal';
import { readMigrationBatchGroups } from './migration-payload';
import { encoder, ownerCodePattern as keyPattern } from './owner-auth';

export const protocol = 'staged-text-v1';
const maxPartLength = 16 * 1024;
export const maxBodyBytes = 128 * 1024;
// Android VoiceHistory applies the same current text limit. Full formatting/history stay fragmented.
const maxNoteTextBytes = 512 * 1024;
const batchFields = z.strictObject({
  number: z.int().positive(),
  sequence: z.int().positive(),
  noteId: z.string().regex(migrationNoteId),
  offset: z.int().nonnegative(),
  part: z.string().min(1).max(maxPartLength).nullable(),
  final: z.boolean(),
});
const batchSchema = batchFields.refine(completeDeletion);
const liveBatchSchema = batchFields.extend({ baseRevision: z.int().positive().nullable().optional() })
  .refine(completeDeletion);
const replacementBatchSchema = batchFields.extend({ baseRevision: z.int().positive().nullable() })
  .refine((value) => completeDeletion(value) && (value.part !== null || value.baseRevision !== null));
export const checkpointSchema = z.strictObject({
  through: z.int().nonnegative(),
  sequence: z.int().nonnegative(),
  manifest: z.string().regex(keyPattern),
});
const noteSchema = z.strictObject({
  id: z.string().regex(migrationNoteId),
  text: z.string(),
  formatting: z.string(),
  created_at_ms: z.int().nonnegative(),
  updated_at_ms: z.int().nonnegative(),
  legacy_saved_time: z.boolean(),
  zone_id_at_capture: z.string().min(1),
  history: z.array(z.strictObject({
    sequence: z.int().positive(),
    group_id: z.int().positive(),
    at_ms: z.int().nonnegative(),
    kind: z.enum(['baseline', 'insert', 'delete', 'replace']),
    offset_utf16: z.int().nonnegative(),
    removed: z.string(),
    inserted: z.string(),
    gap_ms: z.int().positive().nullable(),
  })),
});
export type Batch = z.infer<typeof batchSchema> & { baseRevision?: number | null };
export type Checkpoint = z.infer<typeof checkpointSchema>;
type StageState = { tail: number; generation: number };
export type StageNote = {
  id: string;
  sequence: number;
  first: number;
  last: number;
  text: string | null;
  created: number | null;
  edited: number | null;
  zone: string | null;
};
function completeDeletion(value: z.infer<typeof batchFields>) {
  return value.part !== null || (value.final && value.offset === 0);
}

export async function readStage(db: D1Database, session: string, through: number, activation = false) {
  const state = await db.prepare(`SELECT
    coalesce((SELECT max(batch_number) FROM staged_text_batches WHERE session_id = ?1), 0) AS tail,
    coalesce((SELECT generation FROM staged_text_versions WHERE session_id = ?1), 0) AS generation`)
    .bind(session).first<StageState>();
  if (!state || state.tail < through || (activation && state.tail !== through)) return null;
  const latest = new Map<string, { payload: string | null; note?: StageNote }>();
  const parts: string[] = [];
  let currentId: string | undefined;
  let first = 0;
  let offset = 0;
  let sequence = 0;
  let number = 0;
  const range = { session, first: 1, last: through };
  for await (const group of readMigrationBatchGroups<{ batch_number: number; request_body: string }>(db, [range], 'request_body')) {
    for (const row of group.flatMap(({ rows }) => rows)) {
      const batch = parseBatch(row.request_body);
      if (!batch || row.batch_number !== ++number || batch.number !== number || batch.sequence !== sequence + 1 ||
          batch.offset !== offset || (currentId !== undefined && currentId !== batch.noteId)) return null;
      if (offset === 0) first = number;
      if (batch.part !== null) parts.push(batch.part);
      if (!batch.final) {
        if (batch.part === null) return null;
        currentId = batch.noteId;
        offset += batch.part.length;
        continue;
      }
      const payload = batch.part === null ? null : parts.join('');
      const note = activation ? summarize(payload, batch.noteId, batch.sequence, first, number) : undefined;
      if (activation ? !note : payload !== null && parseJson(payload)?.id !== batch.noteId) return null;
      latest.set(batch.noteId, { payload, note: note ?? undefined });
      parts.length = 0;
      currentId = undefined;
      offset = 0;
      sequence++;
    }
  }
  if (number !== through || currentId !== undefined) return null;
  const lines = await Promise.all([...latest.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(async ([id, { payload }]) =>
      payload === null ? `deleted ${id}\n` : `note ${id} ${await digest(payload)}\n`,
    ));
  return {
    generation: state.generation,
    notes: [...latest.values()].flatMap(({ note }) => note ? [note] : []),
    checkpoint: { through, sequence, manifest: await digest(`${protocol}\n${lines.join('')}`) },
  };
}

export function summarize(payload: string | null, id: string, sequence: number, first: number, last: number): StageNote | null {
  const event = { id, sequence, first, last };
  if (payload === null) return { ...event, text: null, created: null, edited: null, zone: null };
  const parsed = noteSchema.safeParse(parseJson(payload));
  if (!parsed.success || parsed.data.id !== id || encoder.encode(parsed.data.text).length > maxNoteTextBytes) return null;
  const note = parsed.data;
  return { ...event, text: note.text, created: note.created_at_ms,
    edited: note.legacy_saved_time ? null : note.updated_at_ms, zone: note.zone_id_at_capture };
}

export function parseBatch(body: string, mode: boolean | 'live' = false): Batch | null {
  const schema = mode === 'live' ? liveBatchSchema : mode ? replacementBatchSchema : batchSchema;
  const parsed = schema.safeParse(parseJson(body));
  if (!parsed.success) return null;
  // The strict batch schemas have only scalar members. Count their raw names
  // so JSON.parse's last-value rule cannot disagree with SQLite's first-value rule.
  let members = 0;
  for (const [, separator] of body.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)) {
    if (separator) members++;
  }
  return members === Object.keys(parsed.data).length ? parsed.data : null;
}

export function parseJson(body: string) {
  try { return JSON.parse(body); } catch { return null; }
}

export async function digest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
