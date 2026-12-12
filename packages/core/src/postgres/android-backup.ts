import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../index.ts';
import { androidHeads, androidMigration, type AndroidExport } from './android-source.ts';

export interface AndroidDriveCopy {
  manifest: string;
  sha256: string;
  objects: ReadonlyMap<string, string>;
}

const millis = z.int().nonnegative();
const reference = z.object({
  drive_id: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byte_count: z.int().positive(),
});
const manifest = z.object({
  format_version: z.union([z.literal(1), z.literal(2)]),
  created_at_ms: millis,
  entries: z.array(
    z.object({
      id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
      kind: z.enum(['voice', 'text']),
      created_at_ms: millis,
      updated_at_ms: millis,
      zone_id_at_capture: z.string(),
      interrupted: z.boolean(),
      duration_ms: z.int().positive().nullable(),
      payload: reference.nullable(),
      draft: z.boolean().optional(),
      formatting: reference.nullable().optional(),
      edit_chunks: z.array(reference).optional(),
    }),
  ),
});
const change = z.object({
  sequence: z.int().positive(),
  group_id: z.int().positive(),
  at_ms: millis,
  kind: z.enum(['baseline', 'insert', 'delete', 'replace']),
  offset_utf16: z.int().nonnegative(),
  removed: z.string(),
  inserted: z.string(),
  gap_ms: z.int().positive().nullable(),
});
type Edit = z.infer<typeof change>;
function check(valid: unknown): asserts valid {
  if (!valid) throw Error('Invalid backup');
}
function replay(history: Edit[], expected: string, updated: number) {
  let text = '';
  for (const [i, edit] of history.entries()) {
    const { sequence, group_id, kind, offset_utf16: start, removed, inserted, gap_ms } = edit;
    const prior = history[i - 1];
    check(
      sequence === i + 1 && (group_id === sequence || (prior?.group_id === group_id && prior.kind === kind)),
    );
    if (kind === 'baseline') check(i === 0 && !removed && gap_ms === null);
    else {
      check(gap_ms !== null && inserted !== removed);
      check(Boolean(inserted) === (kind !== 'delete') && Boolean(removed) === (kind !== 'insert'));
    }
    check(start <= text.length && text.startsWith(removed, start));
    text = text.slice(0, start) + inserted + text.slice(start + removed.length);
    check(text.length <= 524288);
  }
  check(text === expected && history.at(-1)?.at_ms === updated);
  return history.at(-1)?.kind === 'baseline';
}

// Only accepted text notes participate in journal recovery. Audio and
// private drafts are outside the journal and never enter the import.
export async function verifyAndroidBackup(copy: AndroidDriveCopy, source: AndroidExport) {
  try {
    const bytes = (value: string) => new TextEncoder().encode(value).length;
    check(bytes(copy.manifest) <= 64 * 1024 * 1024 && (await sha256Hex(copy.manifest)) === copy.sha256);
    const { format_version, entries } = manifest.parse(JSON.parse(copy.manifest));
    async function read(ref: z.infer<typeof reference>, limit = 524288) {
      const value = copy.objects.get(ref.drive_id);
      check(
        value !== undefined &&
          value.isWellFormed() &&
          ref.byte_count <= limit &&
          bytes(value) === ref.byte_count &&
          (await sha256Hex(value)) === ref.sha256,
      );
      return value;
    }
    const heads = androidHeads(source);
    for (const [id, op] of heads) if (op.operation_kind === 'delete') heads.delete(id);
    const seen = new Set<string>();
    for (const entry of entries) {
      const { id, created_at_ms, updated_at_ms, zone_id_at_capture, payload } = entry;
      check(!seen.has(id));
      seen.add(id);
      new Intl.DateTimeFormat('en', { timeZone: zone_id_at_capture });
      if (entry.kind === 'voice') {
        check(entry.duration_ms && payload);
        continue;
      }
      check(!entry.duration_ms && !entry.interrupted);
      if (format_version === 2 && entry.draft) continue;
      const text = payload ? await read(payload) : '';
      let formatting = '';
      const history: Edit[] = [];
      if (format_version === 1) {
        check(text.trim());
        history.push({
          sequence: 1,
          group_id: 1,
          kind: 'baseline',
          offset_utf16: 0,
          removed: '',
          inserted: text,
          gap_ms: null,
          at_ms: updated_at_ms,
        });
      } else {
        check(entry.draft === false && entry.formatting !== undefined && entry.edit_chunks?.length);
        if (entry.formatting) {
          formatting = await read(entry.formatting);
          const runs = z
            .array(z.tuple([z.enum(['b', 'i', 'u', 's', 'h1', 'h2']), z.int(), z.int()]))
            .parse(JSON.parse(formatting));
          for (const [, start, end] of runs) check(start >= 0 && start < end && end <= text.length);
        }
        for (const ref of entry.edit_chunks) {
          const lines = (await read(ref, 8 * 1024 * 1024)).replace(/\r?\n$/, '').split(/\r?\n/);
          check(lines.length <= 512);
          for (const line of lines) history.push(change.parse(JSON.parse(line)));
        }
      }
      const legacy_saved_time = replay(history, text, updated_at_ms);
      const op = heads.get(id);
      check(
        op &&
          op.created_at_ms === created_at_ms &&
          op.capture_zone === zone_id_at_capture &&
          op.edited_at_ms === (legacy_saved_time ? null : updated_at_ms),
      );
      const note = androidMigration(op, source.batches);
      check(
        note &&
          canonicalJson(note) ===
            canonicalJson({
              id,
              text,
              created_at_ms,
              updated_at_ms,
              legacy_saved_time,
              zone_id_at_capture,
              formatting,
              history,
            }),
      );
      heads.delete(id);
    }
    return !heads.size;
  } catch {
    // Decoder and validator errors can contain private content.
    return false;
  }
}
