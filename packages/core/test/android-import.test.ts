import { expect, test } from 'vitest';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { graphScopes } from '../src/index.ts';
import {
  androidVisibility,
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
          drive: { version: 1, manifest: {}, verify: async (v) => v === 1 },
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
        await expect(
          importAndroidJournal(db, key, source, {
            drive: { version: 2, manifest: {}, verify: async () => false },
          }),
        ).rejects.toThrow('Invalid import proof');
        expect(
          (
            await importAndroidJournal(db, key, source, {
              drive: { version: 2, manifest: {}, verify: async (v) => v === 2 },
            })
          ).ready,
        ).toBe(true);
        await expect(
          db.query("UPDATE android_notes SET retired_at=NULL,deleted_revision=NULL WHERE note_id='retired'"),
        ).rejects.toThrow();
        await db.query("UPDATE android_journal_authority SET authority='postgres'");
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
        expect((await verifyAndroidImportParity(db, key, source)).ready).toBe(true);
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
