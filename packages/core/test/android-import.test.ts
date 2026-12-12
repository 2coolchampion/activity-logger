import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { graphScopes, sha256Hex } from '../src/index.ts';
import {
  androidVisibility,
  verifyAndroidBackup,
  androidDigest,
  androidFeedRow,
  importAndroidJournal,
  PostgresActionStore,
  verifyAndroidImportParity,
  withPgClient,
  type AndroidExport,
  type AndroidOperation,
} from '../src/postgres/index.ts';

const journal = 'primary-journal';
function accepted(sequence: number, note_id: string, revision = 1): AndroidOperation {
  const text = 'private test ' + sequence;
  return {
    sequence,
    journal,
    note_id,
    operation_id: 'op' + sequence,
    client: 'migration',
    accepted: 1,
    base_revision: revision - 1 || null,
    incoming_text: text,
    result_revision: revision,
    result_text: text,
    cursor: crypto.randomUUID(),
    operation_kind: 'save',
    deleted_revision: null,
    request_note_id: null,
    created_at_ms: sequence === 2 ? null : 123,
    edited_at_ms: null,
    capture_zone: 'Europe/Zagreb',
    fixture_occurred_at_ms: null,
    migration_first_batch: null,
    migration_last_batch: null,
    accepted_at_ms: 1234,
    created_by_connection: null,
    created_by_client: null,
    created_by_label: null,
    source_created_at_ms: null,
  };
}
test('checkpoint resume, delta, exact replay, date partitions and sanitized integrity failure', async () => {
  await withPgClient(
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
    async (db) => {
      const schema = 'android_' + crypto.randomUUID().replaceAll('-', '');
      try {
        await runCoreMigrations(db, { schema });
        await db.query('SET search_path TO ' + schema);
        const { tenantId } = await new PostgresActionStore(db).ensureTenantForOwner('owner');
        const key = { tenantId, journal };
        const source: AndroidExport = {
          journal,
          active: false,
          control: {
            activation: [],
            installation: [],
            finishes: [],
            withdrawn: [],
            grants: [],
            requests: [],
            items: [],
          },
          operations: [],
          batches: [],
          retired: [],
          feed: [],
          floor: null,
        };
        expect((await importAndroidJournal(db, key, source)).ready).toBe(false);
        for (const table of ['entities', 'entity_text_streams', 'android_change_feed'])
          expect((await db.query('SELECT * FROM ' + table)).rows).toHaveLength(0);
        source.active = true;
        expect((await importAndroidJournal(db, key, source)).ready).toBe(true);
        expect((await db.query('SELECT trait_name FROM trait_schemas ORDER BY trait_name')).rows).toEqual([
          { trait_name: '#android-note-meta' },
          { trait_name: '#text-note' },
        ]);
        source.operations.push(accepted(1, 'one'), accepted(2, 'two'));
        source.feed = source.operations.map(androidFeedRow);
        await expect(
          importAndroidJournal(db, key, source, {
            chunkSize: 1,
            afterChunk: async () => {
              throw Error('offline');
            },
          }),
        ).rejects.toThrow('offline');
        expect((await db.query('SELECT processed FROM android_import_checkpoints')).rows[0].processed).toBe(
          '1',
        );
        const report = await importAndroidJournal(db, key, source, {
          chunkSize: 1,
        });
        expect(report).toEqual({ ready: true, digest: await androidDigest(source), mismatches: [] });
        source.operations.push(accepted(3, 'one', 2));
        source.feed = source.operations.map(androidFeedRow);
        const delta = await importAndroidJournal(db, key, source);
        expect(delta.ready).toBe(true);
        expect(await importAndroidJournal(db, key, source)).toEqual(delta);
        expect((await db.query('SELECT * FROM text_stream_commits')).rows).toHaveLength(3);
        expect(
          (
            await db.query(
              "SELECT note_id FROM android_notes WHERE capture_zone='Europe/Zagreb' AND created_at_ms=123",
            )
          ).rows,
        ).toEqual([{ note_id: 'one' }]);
        expect((await db.query('SELECT note_id FROM android_notes WHERE unknown_date')).rows).toEqual([
          { note_id: 'two' },
        ]);
        const removed = {
          ...accepted(4, 'retired'),
          operation_kind: 'delete',
          incoming_text: '',
          result_text: '',
        };
        source.operations.push(removed);
        source.retired.push({ journal, note_id: 'retired', revision: 1 });
        source.feed.push(androidFeedRow(removed));
        expect((await importAndroidJournal(db, key, source)).ready).toBe(true);
        await expect(
          db.query("UPDATE android_notes SET retired_at=NULL,deleted_revision=NULL WHERE note_id='retired'"),
        ).rejects.toThrow();

        const store = new PostgresActionStore(db);
        const auth = {
          tenantId,
          ownerHash: 'owner',
          credentialEpoch: 1,
          actorId: 'owner',
          transport: 'ui' as const,
          scopes: graphScopes,
          connection: { id: 'ui', clientName: 'Web', label: 'owner', ownerLabel: null },
          excludedEntityIds: [],
          revokedAtMs: null,
          expiresAtMs: null,
        };
        const entity_id = (await db.query("SELECT entity_id FROM android_notes WHERE note_id='one'")).rows[0]
          .entity_id;
        expect(await store.findEntity(tenantId, entity_id, false)).toBeUndefined();
        expect(await store.text.search(auth, 'private', false)).toEqual([]);
        await expect(store.text.read(auth, entity_id, false)).rejects.toThrow();
        await db.query('UPDATE entities SET is_secret=true WHERE entity_id=$1', [entity_id]);
        const mismatch = await verifyAndroidImportParity(db, key, source);
        expect(mismatch.ready).toBe(false);
        expect(mismatch.mismatches).toContain('visibility');
        expect(JSON.stringify(mismatch)).not.toMatch(/private/);
        await db.query('UPDATE entities SET is_secret=false WHERE entity_id=$1', [entity_id]);
        await db.query("UPDATE android_journal_authority SET authority='postgres'");
        await store.transaction((tx) =>
          tx.text.edit(auth, {
            entity_id,
            operation_id: 'protect',
            base_revision: 2,
            start_utf16: 0,
            end_utf16: 7,
            label: '#secret',
            is_secret: true,
          }),
        );
        expect((await androidVisibility(db, key, source)).get('one')?.text).toBe('[REDACTED] test 3');
        expect((await verifyAndroidImportParity(db, key, source)).mismatches).toContain('visibility');
        await db.query('DELETE FROM entity_text_spans WHERE entity_id=$1', [entity_id]);
        await expect(androidVisibility(db, key, source)).rejects.toMatchObject({ status: 503 });
        await db.query("UPDATE entity_text_streams SET plain_text='sensitive corruption'");
        const failure = await verifyAndroidImportParity(db, key, source);
        expect(failure.ready).toBe(false);
        expect(failure.mismatches).toContain('projection');
        expect(JSON.stringify(failure)).not.toMatch(/private|sensitive/);
      } finally {
        await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      }
    },
  );
});

test.each([1, 2])(
  'Drive v%i restores the verified migration payload with edit times and formatting',
  async (version) => {
    const legacy = version === 1;
    const id = '53936038-ddef-4be2-aba0-fd09a7440a7d';
    const original = 'Walked 5 minutes.';
    const baseline = {
      sequence: 1,
      group_id: 1,
      at_ms: 100,
      kind: 'baseline',
      offset_utf16: 0,
      removed: '',
      inserted: original,
      gap_ms: null,
    };
    const edit = {
      sequence: 2,
      group_id: 2,
      at_ms: 110,
      kind: 'replace',
      offset_utf16: 7,
      removed: '5',
      inserted: '10',
      gap_ms: 10,
    };
    const text = legacy ? original : 'Walked 10 minutes.';
    const note = {
      id,
      text,
      created_at_ms: 40,
      updated_at_ms: legacy ? 100 : 110,
      legacy_saved_time: legacy,
      zone_id_at_capture: 'UTC',
      formatting: legacy ? '' : '[["b",0,6]]',
      history: legacy ? [baseline] : [baseline, edit],
    };
    const objects = new Map([['file-0', text]]);
    async function file(drive_id: string, value: string) {
      objects.set(drive_id, value);
      return { drive_id, byte_count: new TextEncoder().encode(value).length, sha256: await sha256Hex(value) };
    }
    const manifest = legacy
      ? await readFile(new URL('../../../app/src/test/resources/old-walk-backup.json', import.meta.url), 'utf8')
      : JSON.stringify({
          format_version: 2,
          created_at_ms: 120,
          entries: [
            {
              id,
              kind: 'text',
              created_at_ms: 40,
              updated_at_ms: 110,
              zone_id_at_capture: 'UTC',
              duration_ms: null,
              interrupted: false,
              draft: false,
              payload: await file('file-0', 'Walked 10 minutes.'),
              formatting: await file('styles', '[["b",0,6]]'),
              edit_chunks: [
                await file('first', JSON.stringify(baseline) + '\n'),
                await file('second', JSON.stringify(edit) + '\n'),
              ],
            },
          ],
        });
    const drive = { manifest, sha256: await sha256Hex(manifest), objects };
    const session_id = crypto.randomUUID(),
      cursor = crypto.randomUUID();
    const op = {
      ...accepted(1, id),
      operation_id: session_id + ':1',
      created_at_ms: 40,
      edited_at_ms: legacy ? null : 110,
      capture_zone: 'UTC',
      incoming_text: text,
      result_text: text,
      migration_first_batch: 1,
      migration_last_batch: 1,
      cursor,
    };
    const batch = (data: typeof note) => ({
      session_id,
      batch_number: 1,
      request_body: JSON.stringify({
        sequence: 1,
        number: 1,
        noteId: id,
        offset: 0,
        final: true,
        part: JSON.stringify(data),
      }),
    });
    const source: AndroidExport = {
      journal,
      active: true,
      control: {
        activation: [
          {
            journal,
            session_id,
            through_batch: 1,
            through_event: 1,
            manifest: 'sealed',
            cursor,
            active: 1,
            original_phone_removed_at_ms: null,
          },
        ],
        installation: [],
        finishes: [],
        withdrawn: [],
        grants: [],
        requests: [],
        items: [],
      },
      operations: [op],
      batches: [batch(note)],
      feed: [],
      floor: { journal, sequence: 1, cursor },
      retired: [],
    };
    const expectedDigest = await androidDigest(source);
    await withPgClient(
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
      async (db) => {
        const schema = 'restore_' + crypto.randomUUID().replaceAll('-', '');
        try {
          await runCoreMigrations(db, { schema });
          await db.query('SET search_path TO ' + schema);
          const { tenantId } = await new PostgresActionStore(db).ensureTenantForOwner('owner');
          const key = { tenantId, journal };
          expect((await importAndroidJournal(db, key, source, { drive, expectedDigest })).ready).toBe(true);
          for (const changed of [
            { zone_id_at_capture: 'Asia/Tokyo' },
            { created_at_ms: 41 },
            { updated_at_ms: 111 },
            { formatting: '[]' },
            { history: [] },
          ]) {
            expect(
              await verifyAndroidBackup(drive, { ...source, batches: [batch({ ...note, ...changed })] }),
            ).toBe(false);
          }
          if (!legacy) {
            const broken = JSON.parse(manifest);
            broken.entries[0].edit_chunks[1] = await file('wrong', JSON.stringify({ ...edit, removed: '6' }));
            const altered = JSON.stringify(broken);
            expect(
              await verifyAndroidBackup(
                { ...drive, manifest: altered, sha256: await sha256Hex(altered) },
                source,
              ),
            ).toBe(false);
          }
          objects.set('file-0', 'corrupt');
          await expect(importAndroidJournal(db, key, source, { drive, expectedDigest })).rejects.toThrow(
            'Invalid import proof',
          );
        } finally {
          await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        }
      },
    );
  },
);
