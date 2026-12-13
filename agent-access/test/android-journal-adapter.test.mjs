import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { openSqliteD1 } from './sqlite-d1.mjs';

// Worker imports omit the extension. Resolve them inside this test process so
// Node can run the checked-in TypeScript directly.
const workerSrc = new URL('../src/', import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(workerSrc) && specifier.startsWith('./') && !extname(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
import { runCoreMigrations } from '@activity-logger/core/migrations';
import {
  PostgresActionStore,
  withPgClient,
  readAndroidD1,
  readAndroidPostgres,
  importAndroidJournal,
  verifyAndroidImportParity,
} from '@activity-logger/core/postgres';
import { executeAction, graphScopes, syncActionRegistry } from '@activity-logger/core';
const { androidJournal, androidStage } = await import('../src/android-journal-adapter.ts');
const { cutoverAndroid, reconcileAndroidRollback, resumeAndroidAuthority } =
  await import('../src/android-cutover.ts');
const { digest, readStage } = await import('../src/staging-protocol.ts');
const { sealActivation, promoteActivation } = await import('../src/migration-activation.ts');
const { ownerId } = await import('../src/owner-auth.ts');
const legacy = await import('../src/synced-query-store.ts');
const { createSyncedQueryServer } = await import('../src/synced-query.ts');
loader.deregister();

const journal = 'primary-journal',
  code = 'a'.repeat(64),
  credential = 'b'.repeat(64);
const connection = { id: randomUUID(), label: 'Agent', clientName: 'Verified client', ownerLabel: 'Editor' };
const owner = await ownerId(code);
const scope = {
  field: 'created_at',
  fromMs: 1,
  toMs: Date.now() + 86400000,
  zone: 'UTC',
  wholeDays: false,
  fromDisplay: 'start',
  toDisplay: 'end',
};
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

function body(number, text, baseRevision) {
  const part =
    text === null
      ? null
      : JSON.stringify({
          id: 'phone',
          text,
          formatting: '[]',
          created_at_ms: 1200,
          updated_at_ms: 1500,
          legacy_saved_time: false,
          zone_id_at_capture: 'Europe/Zagreb',
          history: [
            {
              sequence: 1,
              group_id: 1,
              at_ms: 1200,
              kind: 'baseline',
              offset_utf16: 0,
              removed: '',
              inserted: text,
              gap_ms: null,
            },
          ],
        });
  return JSON.stringify({
    number,
    sequence: number,
    noteId: 'phone',
    offset: 0,
    part,
    final: true,
    baseRevision,
  });
}

async function fixture(run) {
  const d1 = openSqliteD1();
  d1.migrate(new URL('../fixture-migrations/', import.meta.url));
  const session = randomUUID();
  const auth = { session, owner, credentialHash: await digest(credential) };
  await d1.batch([
    d1.prepare('INSERT INTO synced_fixture_journals VALUES (?,0)').bind(journal),
    d1
      .prepare('INSERT INTO release_stage_installations VALUES (?,?,?,?,?,?)')
      .bind(journal, randomUUID(), session, owner, 'attempt', auth.credentialHash),
  ]);
  const schema = 'bridge_' + randomUUID().replaceAll('-', '');
  const endpoint = new URL(url);
  endpoint.searchParams.set('options', '-c search_path=' + schema);
  const graph = { connectionString: endpoint.href };
  async function phone(action, payload, status = 200, binding = graph) {
    const request = new Request('https://example.org/v1/journal-staging/sessions/' + session + '/' + action, {
      headers: { Authorization: 'Bearer ' + credential },
      method: payload === undefined ? 'GET' : 'POST',
      body: payload,
    });
    const response = await androidStage(request, d1, journal, code, binding);
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  await withPgClient(url, async (db) => {
    try {
      await runCoreMigrations(db, { schema });
      await db.query('SET search_path TO ' + schema);
      const store = new PostgresActionStore(db);
      const tenant = await store.ensureTenantForOwner(owner);
      const key = { tenantId: tenant.tenantId, journal };
      await phone('batches', body(1, 'alpha beta'));
      const stage = await readStage(d1, session, 1, true);
      await sealActivation(d1, journal, session, stage, auth);
      const inactive = await readAndroidD1(d1, journal);
      assert.deepEqual(inactive.batches, []);
      assert.equal((await importAndroidJournal(db, key, inactive)).ready, false);
      for (const name of ['entities', 'entity_text_streams', 'android_change_feed'])
        assert.equal((await db.query('SELECT * FROM ' + name)).rowCount, 0);
      await promoteActivation(d1, journal, session);
      const before = await phone('snapshot');
      const original = await androidJournal(d1, journal);
      const q = await legacy.makeRequest(original, owner, connection, scope, Date.now() + 31 * 86400000);
      assert.ok(await legacy.grantReadAccess(original, owner, q.id));
      const [grant] = await legacy.listGrants(original, owner);
      assert.ok(await legacy.renameGrant(original, owner, grant.id, 'Approved client'));
      await legacy.startExecution(original, owner, connection, q.id, Date.now());
      const {
        items: [item],
      } = await legacy.pageExecution(original, owner, connection, q.id, Date.now(), undefined, 1);
      assert.equal(item.preview, 'alpha beta');
      const report = await cutoverAndroid(db, d1, key);
      assert.equal(report.ready, true, JSON.stringify(report));
      await assert.rejects(legacy.makeRequest(original, owner, connection, scope, null));
      const adapter = await androidJournal(d1, journal, graph);
      await assert.rejects(androidJournal(d1, journal));
      assert.deepEqual(await phone('snapshot'), before);
      await phone('changes', undefined, 410);
      assert.deepEqual((await phone('changes?after=' + before.cursor)).changes, []);
      const entity_id = (await db.query('SELECT entity_id FROM android_notes')).rows[0].entity_id;
      const web = {
        ...tenant,
        transport: 'ui',
        connection,
        scopes: graphScopes,
        actorId: 'owner',
        excludedEntityIds: [],
        expiresAtMs: null,
        revokedAtMs: null,
      };
      const edit = (input) =>
        store.transaction((tx) => tx.text.edit(web, { entity_id, operation_id: randomUUID(), ...input }));
      await run({
        key,
        db,
        d1,
        phone,
        adapter,
        pg: adapter.postgres,
        edit,
        web,
        store,
        entity_id,
        original,
        ref: item.ref,
        id: q.id,
        before,
      });
    } finally {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      d1.close();
    }
  });
}

test('activated phone, Web and MCP share revisions, stable anchors and exact post-write rollback', () =>
  fixture(async ({ key, db, d1, phone, adapter, pg, edit, web, store, entity_id, ref, id, before }) => {
    const span = await edit({
      base_revision: 1,
      start_utf16: 6,
      end_utf16: 10,
      label: 'word',
      is_secret: false,
    });
    await edit({ base_revision: 2, start_utf16: 0, end_utf16: 0, text: 'Web ' });
    const page = await phone('changes?after=' + before.cursor);
    assert.equal(page.changes.length, 1);
    assert.equal(page.changes[0].provenance.clientName, 'Activity Logger Web');
    assert.deepEqual(await phone('live-batches', body(2, 'stale', 1)), {
      acknowledged: 2,
      conflictRevision: 2,
    });
    const recovery = body(3, 'Phone beta!', 2);
    for (let i = 0; i < 2; i++) assert.deepEqual(await phone('live-batches', recovery), { acknowledged: 3 });
    await phone('live-batches', body(3, 'changed', 2), 409);
    const input = {
      operationId: randomUUID(),
      noteId: 'phone',
      baseRevision: 3,
      text: 'MCP beta!',
      sourceEditedAtMs: null,
    };
    const result = await pg.editSyncedNote(adapter, connection, input);
    assert.equal(result.status, 'edited');
    assert.deepEqual(await pg.editSyncedNote(adapter, connection, input), result);
    const current = await store.text.read(web, entity_id, false);
    assert.equal(current.plain_text, input.text);
    assert.equal(current.spans[0].span_id, span.span_id);
    assert.equal(current.plain_text.slice(current.spans[0].start_utf16, current.spans[0].end_utf16), 'beta');
    const latest = await phone('changes?after=' + page.cursor);
    assert.equal(latest.changes.at(-1).provenance.connectionId, connection.id);
    assert.equal(
      (await pg.readExecution(adapter, owner, connection, id, Date.now(), [ref])).get(ref).text,
      'alpha beta',
    );
    const fresh = await pg.makeRequest(adapter, owner, connection, scope, null);
    assert.equal(fresh.status, 'approved');
    await pg.startExecution(adapter, owner, connection, fresh.id, Date.now());
    assert.equal(
      (await pg.pageExecution(adapter, owner, connection, fresh.id, Date.now(), undefined, 10)).items[0]
        .preview,
      input.text,
    );
    const [grant] = await pg.listGrants(adapter, owner);
    assert.equal(grant.label, 'Approved client');
    assert.ok(await pg.revokeGrant(adapter, owner, grant.id));
    const create = { operationId: randomUUID(), text: 'new note', captureZone: 'UTC', sourceCreatedAtMs: null };
    const created = await pg.createSyncedNote(adapter, connection, create);
    assert.equal(created.status, 'created');
    assert.equal((await readAndroidD1(d1, journal)).operations.length, 1);
    await reconcileAndroidRollback(db, d1, key);
    await assert.rejects(pg.createSyncedNote(adapter, connection, create));
    const restored = await androidJournal(d1, journal);
    assert.deepEqual(await legacy.listGrants(restored, owner), []);
    assert.equal((await legacy.editSyncedNote(restored, connection, input)).note.cursor, result.note.cursor);
    assert.equal(
      (await legacy.createSyncedNote(restored, connection, create)).note.cursor,
      created.note.cursor,
    );
    assert.deepEqual(await phone('live-batches', recovery), { acknowledged: 3 });
    assert.equal((await phone('changes?after=' + page.cursor)).changes.length, 3);
    assert.equal((await verifyAndroidImportParity(db, key, await readAndroidD1(d1, journal))).ready, true);
  }));

test('live secret markers cover frozen pages, histories and snapshots and stale projections close reads', () =>
  fixture(async ({ phone, adapter, pg, edit, ref, id, db }) => {
    await edit({ base_revision: 1, start_utf16: 6, end_utf16: 10, label: '#secret', is_secret: true });
    assert.equal(
      (await pg.readExecution(adapter, owner, connection, id, Date.now(), [ref])).get(ref).text,
      'alpha [REDACTED]',
    );
    assert.doesNotMatch(JSON.stringify(await phone('snapshot')), /beta|history/);
    assert.deepEqual(await phone('live-batches', body(2, 'unsafe', 1)), {
      acknowledged: 2,
      conflictRevision: 1,
    });
    assert.equal(
      (
        await pg.editSyncedNote(adapter, connection, {
          operationId: randomUUID(),
          noteId: 'phone',
          baseRevision: 1,
          text: 'unsafe',
          sourceEditedAtMs: null,
        })
      ).status,
      'conflict',
    );
    await db.query("UPDATE entity_text_streams SET plain_text='bad'");
    await assert.rejects(pg.readExecution(adapter, owner, connection, id, Date.now(), [ref]));
    await phone('snapshot', undefined, 503);
  }));

test('retirement cannot resurrect and return-to-local fences reads while preserving reconciliation', () =>
  fixture(async ({ phone, adapter, pg, db, key }) => {
    const deletion = body(2, null, 1);
    assert.deepEqual(await phone('live-batches', deletion), { acknowledged: 2 });
    assert.deepEqual(await phone('live-batches', body(3, 'restore', 2)), {
      acknowledged: 3,
      deletedRevision: 2,
    });
    assert.equal(
      (
        await pg.editSyncedNote(adapter, connection, {
          operationId: randomUUID(),
          noteId: 'phone',
          baseRevision: 2,
          text: 'restore',
          sourceEditedAtMs: null,
        })
      ).status,
      'retired',
    );
    assert.deepEqual((await phone('snapshot')).notes, []);
    assert.equal((await phone('rollback', '')).state, 'rolled_back');
    await phone('snapshot', undefined, 404);
    await phone('live-batches', body(4, 'new', 2), 409);
    assert.deepEqual(await phone('reconcile', JSON.stringify({ number: 2, digest: await digest(deletion) })), {
      acknowledged: 2,
    });
    assert.equal((await readAndroidPostgres(db, key)).active, false);
  }));

test('divergent projection refuses the final switch and leaves both paths fenced', () =>
  fixture(async ({ db, d1, key, phone, pg, adapter, edit }) => {
    await reconcileAndroidRollback(db, d1, key);
    await db.query("UPDATE android_notes SET capture_zone='wrong'");
    const mismatch = await cutoverAndroid(db, d1, key);
    assert.equal(mismatch.ready, false);
    assert.ok(mismatch.mismatches.includes('capture_zone'));
    await phone('snapshot', undefined, 503);
    await assert.rejects(pg.listGrants(adapter, owner));
    await assert.rejects(edit({ base_revision: 1, start_utf16: 0, end_utf16: 0, text: 'cannot fork' }));
    await resumeAndroidAuthority(db, d1, key);
    assert.equal((await phone('snapshot')).notes[0].text, 'alpha beta');
  }));

test('a changed recovery grant cannot silently overwrite security state or route to stale D1', () =>
  fixture(async ({ db, d1, key, phone, pg, adapter }) => {
    await pg.createSyncedNote(adapter, connection, {
      operationId: randomUUID(),
      text: 'PG only',
      captureZone: 'UTC',
      sourceCreatedAtMs: null,
    });
    await d1.prepare('UPDATE synced_read_grants SET revoked_at_ms=1234').run();
    await assert.rejects(reconcileAndroidRollback(db, d1, key), /diverged/);
    await phone('snapshot', undefined, 503);
    await resumeAndroidAuthority(db, d1, key);
    assert.equal((await phone('snapshot')).notes.length, 2);
  }));

test('a live return-to-local fence withdraws graph text without discarding the final receipt', () =>
  fixture(async ({ phone, store, web, entity_id, pg, adapter }) => {
    await phone('rollback', '');
    await assert.rejects(store.text.read(web, entity_id, false));
    assert.equal(
      (
        await pg.createSyncedNote(adapter, connection, {
          operationId: randomUUID(),
          text: 'closed',
          captureZone: 'UTC',
          sourceCreatedAtMs: null,
        })
      ).status,
      'inactive',
    );
    assert.equal((await phone('finish')).state, 'rolled_back');
  }));

test('the same scoped MCP server uses existing grants on Postgres and after D1 reconciliation', () =>
  fixture(async ({ adapter, key, d1, db }) => {
    async function exercise(selected) {
      const server = createSyncedQueryServer(selected, 'https://example.org', owner, connection, null, {
        canRead: true,
        canWrite: true,
      });
      const client = new Client(
        { name: 'bridge-test', version: '1' },
        { versionNegotiation: { mode: 'legacy' } },
      );
      const [left, right] = InMemoryTransport.createLinkedPair();
      await server.connect(right);
      await client.connect(left);
      try {
        const call = async (name, args) => {
          const result = await client.callTool({ name, arguments: args });
          assert.ok(!result.isError, JSON.stringify(result.content));
          return result.structuredContent;
        };
        const request = await call('request_synced_notes', {
          from: '1970-01-01',
          to: '1970-01-02',
          time_zone: 'UTC',
        });
        assert.equal(request.status, 'approved');
        const { execution_id } = request;
        const page = await call('list_synced_notes', { execution_id });
        const note = page.notes[0];
        assert.equal(note.note_id, 'phone');
        const details = await call('get_synced_notes', { execution_id, refs: [note.ref] });
        assert.equal(details.notes[0].text, 'alpha beta');
        const created = await call('create_synced_note', {
          operation_id: randomUUID(),
          text: 'MCP created',
          capture_zone: 'UTC',
        });
        const edited = await call('edit_synced_note', {
          operation_id: randomUUID(),
          text: 'MCP edited',
          note_id: created.note_id,
          base_revision: created.revision,
        });
        assert.equal(edited.provenance.connection_id, connection.id);
      } finally {
        await client.close();
        await server.close();
      }
    }
    await exercise(adapter);
    await reconcileAndroidRollback(db, d1, key);
    await exercise(await androidJournal(d1, journal));
  }));

async function retireNote(store, web, container_id) {
  const impact = await executeAction(
    syncActionRegistry,
    'container_deletion_impact',
    { container_id },
    web,
    store,
  );
  assert.equal(impact.status, 'inspected');
  const { base_revision, impact_token } = impact;
  const result = await executeAction(
    syncActionRegistry,
    'container_retire',
    { operation_id: randomUUID(), container_id, base_revision, impact_token },
    web,
    store,
  );
  assert.equal(result.status, 'retired');
}

test('graph archive publishes a tombstone and retires the identity across rollback', () =>
  fixture(async ({ phone, store, web, entity_id, before, db, d1, key }) => {
    await store.upsertConnectionPolicy(web);
    await retireNote(store, web, entity_id);
    assert.deepEqual((await phone('changes?after=' + before.cursor)).changes, [
      { noteId: 'phone', revision: 2, deleted: true },
    ]);
    await reconcileAndroidRollback(db, d1, key);
    assert.deepEqual(await phone('live-batches', body(2, 'restore', 2)), {
      acknowledged: 2,
      deletedRevision: 2,
    });
  }));

test('opaque cursor pages before a deletion remain identical after reconciliation', () =>
  fixture(async ({ db, d1, key, phone, before }) => {
    await phone('live-batches', body(2, 'plain', 1));
    await phone('live-batches', body(3, null, 2));
    const first = await phone('changes?limit=1&after=' + before.cursor);
    assert.equal(first.changes[0].text, 'plain');
    assert.equal(first.more, true);
    const last = await phone('changes?after=' + first.cursor);
    assert.deepEqual(last.changes, [{ noteId: 'phone', revision: 3, deleted: true }]);
    await reconcileAndroidRollback(db, d1, key);
    assert.deepEqual(await phone('changes?limit=1&after=' + before.cursor), first);
    assert.deepEqual(await phone('changes?after=' + first.cursor), last);
  }));

test('archiving a secret Entity never makes its private edit history replayable on D1', () =>
  fixture(async ({ db, d1, key, web, store, entity_id, edit }) => {
    const prior = await readAndroidD1(d1, journal);
    await store.upsertConnectionPolicy(web);
    await edit({ base_revision: 1, start_utf16: 0, end_utf16: 0, text: 'private ' });
    await executeAction(
      syncActionRegistry,
      'entity_update',
      { operation_id: randomUUID(), entity_id, base_revision: 1, is_secret: true },
      web,
      store,
    );
    await retireNote(store, web, entity_id);
    await assert.rejects(reconcileAndroidRollback(db, d1, key), /Graph protection/);
    assert.deepEqual(await readAndroidD1(d1, journal), prior);
  }));

test('lost rollback publication excludes opposite transitions and cannot reopen a later fence', () =>
  fixture(async ({ db, d1, key }) => {
    let stale;
    const delayed = new Proxy(d1, {
      get(target, name) {
        if (name !== 'prepare') return target[name];
        return (sql) => {
          const statement = target.prepare(sql);
          if (!sql.includes('UPDATE android_route SET authority=')) return statement;
          return {
            bind(...args) {
              stale = statement.bind(...args);
              return {
                run() {
                  throw Error('lost publication');
                },
              };
            },
          };
        };
      },
    });
    await assert.rejects(reconcileAndroidRollback(db, delayed, key), /lost publication/);
    await assert.rejects(cutoverAndroid(db, d1, key), /outstanding/);
    await resumeAndroidAuthority(db, d1, key);
    await db.query("UPDATE android_notes SET capture_zone='wrong'");
    assert.equal((await cutoverAndroid(db, d1, key)).ready, false);
    assert.equal((await stale.run()).meta.changes, 0);
    assert.equal((await d1.prepare('SELECT authority FROM android_route').first()).authority, 'fenced');
    await d1.prepare('UPDATE android_route SET transition_generation=transition_generation-1').run();
    await assert.rejects(resumeAndroidAuthority(db, d1, key), /generation/);
  }));

test('rollback invalidates cached graph data and D1 return to local keeps it inaccessible', () =>
  fixture(async ({ db, d1, key, phone, web, store, entity_id }) => {
    await store.upsertConnectionPolicy(web);
    const first = await store.pullSync(web, { afterSeq: 0 });
    assert.equal(first.snapshot.textStreams.length, 1);
    await reconcileAndroidRollback(db, d1, key);
    const gone = await store.pullSync(web, { afterSeq: first.snapshotSeq });
    assert.equal(gone.mode, 'snapshot');
    assert.deepEqual(gone.snapshot.entities, []);
    assert.deepEqual(gone.snapshot.traits, []);
    assert.equal(gone.snapshot.textStreams, undefined);
    await phone('rollback', '');
    await assert.rejects(store.text.read(web, entity_id, false));
    assert.deepEqual(await store.text.search(web, 'alpha', false), []);
    assert.ok(!(await store.findEntity(key.tenantId, entity_id, false)));
  }));

test('repeated words keep their anchored character and ambiguous deletions produce durable conflicts', () =>
  fixture(async ({ edit, phone, web, store, entity_id, pg, adapter }) => {
    await edit({ base_revision: 1, start_utf16: 0, end_utf16: 10, text: 'A x x Z' });
    const span = await edit({
      base_revision: 2,
      start_utf16: 2,
      end_utf16: 3,
      label: 'first',
      is_secret: false,
    });
    assert.deepEqual(await phone('live-batches', body(2, 'B x x Y', 2)), { acknowledged: 2 });
    const current = await store.text.read(web, entity_id, false);
    assert.equal(current.spans[0].span_id, span.span_id);
    assert.equal(current.spans[0].start_utf16, 2);
    assert.equal(current.spans[0].end_utf16, 3);
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await phone('live-batches', body(3, 'B x Y', 3)), {
        acknowledged: 3,
        conflictRevision: 3,
      });
    assert.equal(
      (
        await pg.editSyncedNote(adapter, connection, {
          operationId: randomUUID(),
          noteId: 'phone',
          baseRevision: 3,
          text: 'B x Y',
          sourceEditedAtMs: null,
        })
      ).status,
      'conflict',
    );
    assert.deepEqual(await store.text.read(web, entity_id, false), current);
  }));

test('bridge schemas resist apply and rollback, and parity verifies the active definition', () =>
  fixture(async ({ web, store, phone, db, key }) => {
    await store.upsertConnectionPolicy(web);
    for (const trait_name of ['#text-note', '#android-note-meta']) {
      const input = { operation_id: randomUUID(), trait_name };
      await assert.rejects(
        executeAction(
          syncActionRegistry,
          'schema_apply',
          { ...input, schema: { type: 'string' }, base_version: 1 },
          web,
          store,
        ),
        { status: 409 },
      );
      await assert.rejects(
        executeAction(
          syncActionRegistry,
          'schema_rollback',
          { ...input, operation_id: randomUUID(), target_version: 1 },
          web,
          store,
        ),
        { status: 409 },
      );
    }
    assert.deepEqual(await phone('live-batches', body(2, 'still writable', 1)), { acknowledged: 2 });
    await db.query("UPDATE trait_schema_versions SET schema_jsonb='{}' WHERE trait_name='#android-note-meta'");
    const report = await verifyAndroidImportParity(db, key, await readAndroidPostgres(db, key));
    assert.equal(report.ready, false);
    assert.ok(report.mismatches.includes('schema'));
  }));

test('redaction expansion is checked on promotion and later Span visibility changes', () =>
  fixture(async ({ edit, web, store, entity_id }) => {
    await store.upsertConnectionPolicy(web);
    await edit({ base_revision: 1, start_utf16: 0, end_utf16: 10, text: 'a'.repeat(512 * 1024) });
    const mark = { base_revision: 2, start_utf16: 0, end_utf16: 1 };
    await assert.rejects(edit({ ...mark, label: '#secret', is_secret: true }), { status: 409 });
    const span = await edit({ ...mark, label: 'word', is_secret: false });
    await assert.rejects(
      executeAction(
        syncActionRegistry,
        'entity_update',
        { operation_id: randomUUID(), entity_id: span.span_entity_id, base_revision: 1, is_secret: true },
        web,
        store,
      ),
      { status: 409 },
    );
    assert.equal((await store.text.read(web, entity_id, false)).spans[0].is_secret, false);
  }));
