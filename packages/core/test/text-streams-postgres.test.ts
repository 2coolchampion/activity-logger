import { LoroDoc } from 'loro-crdt';
import { loroEngine } from '@activity-logger/text-stream';
import { test, expect } from 'vitest';
import { syncActionRegistry, executeAction, graphScopes, type ActionAuthContext } from '../src/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';
import { PostgresActionStore, withPgClient, type StreamJob } from '../src/postgres/index.ts';

test('text reservations fail closed and replay exactly one graph commit', async () => {
  await withPgClient(
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
    async (db) => {
      const schema = 'stream_' + crypto.randomUUID().replaceAll('-', '');
      try {
        await runCoreMigrations(db, { schema });
        await db.query('SET search_path TO ' + schema);
        const store = new PostgresActionStore(db);
        const auth: ActionAuthContext = {
          ...(await store.ensureTenantForOwner('owner')),
          actorId: 'owner',
          transport: 'ui',
          connection: { id: 'ui', label: 'test', ownerLabel: null, clientName: 'web' },
          revokedAtMs: null,
          expiresAtMs: null,
          excludedEntityIds: [],
          scopes: graphScopes,
        };
        await store.upsertConnectionPolicy(auth);
        const restricted = { ...auth, scopes: ['graph:read', 'graph:write'] };
        const call = (name: string, input: unknown, caller = auth) =>
          executeAction(syncActionRegistry, name, input, caller, store);
        const { entity_id } = await call('entity_create', { operation_id: 'create' });
        const target = { entity_id };
        const pending = { status: 503, code: 'projection_pending' };
        await expect(call('text_read', target)).rejects.toMatchObject(pending);
        const edit = {
          ...target,
          operation_id: 'patch',
          base_revision: 0,
          start_utf16: 0,
          end_utf16: 0,
          text: 'aΩΨχb',
        };
        await call('text_patch', edit);
        const other = await call('entity_create', { operation_id: 'other' });
        const conflict = { status: 409 };
        await expect(call('text_patch', { ...edit, entity_id: other.entity_id })).rejects.toMatchObject(
          conflict,
        );
        await expect(call('entity_create', { operation_id: 'patch' })).rejects.toMatchObject(conflict);
        await expect(
          call('text_patch', { ...edit, operation_id: 'create', base_revision: 1 }),
        ).rejects.toMatchObject(conflict);
        await expect(call('text_patch', { ...edit, operation_id: 'stale' })).rejects.toMatchObject({
          status: 409,
        });
        const promote = {
          ...target,
          operation_id: 'one',
          base_revision: 1,
          start_utf16: 1,
          end_utf16: 3,
          label: 'ΩΨ',
          is_secret: true,
        };
        let job: StreamJob | undefined;
        store.text.stage = async (intent) => {
          job = intent;
        };
        const receipt = await call('text_promote', promote);
        await expect(call('entity_create', { operation_id: 'one' })).rejects.toMatchObject(conflict);
        for (const caller of [auth, restricted]) {
          await expect(call('text_read', target, caller)).rejects.toMatchObject(pending);
          await expect(call('text_search', { query: 'Ω' }, caller)).rejects.toMatchObject(pending);
          await expect(store.pullSync(caller, { afterSeq: 0 })).rejects.toMatchObject(pending);
        }
        store.text.stage = undefined;
        // A substituted DO outbox must never overwrite the reserved revision.
        const wrongImage = (await db.query('SELECT snapshot_bytes FROM entity_text_streams')).rows[0]
          .snapshot_bytes;
        await expect(
          store.transaction((tx) => tx.text.flush({ ...job!, snapshot: wrongImage })),
        ).rejects.toMatchObject(pending);
        await expect(
          store.transaction((tx) =>
            tx.text.flush({ ...job!, receipt: { ...job!.receipt, edge_id: crypto.randomUUID() } }),
          ),
        ).rejects.toMatchObject(pending);
        for (let retry = 0; retry < 2; retry++) await store.transaction((tx) => tx.text.flush(job!));
        const committedSeq = store.syncSeq;
        expect(await call('text_promote', promote)).toEqual(receipt);
        expect(store.syncSeq).toBe(committedSeq);
        await expect(call('text_promote', { ...promote, label: 'changed' })).rejects.toMatchObject({
          status: 409,
        });
        const { rows } =
          await db.query(`SELECT c.operation_id FROM text_stream_commits c JOIN entity_text_spans s
        USING(tenant_id,entity_id,span_id,span_entity_id,edge_id)
        JOIN entities e ON e.tenant_id=s.tenant_id AND e.entity_id=s.span_entity_id
        JOIN edges l ON l.tenant_id=s.tenant_id AND l.edge_id=s.edge_id
        WHERE relation_type='contains_span' AND e.is_secret AND l.is_secret`);
        expect(rows).toEqual([{ operation_id: 'one' }]);
        expect(
          (await db.query("SELECT record_kind FROM sync_log WHERE operation_id='one' ORDER BY seq")).rows.map(
            (r) => r.record_kind,
          ),
        ).toEqual(['entity', 'edge', 'text_stream']);
        await call('text_promote', {
          ...promote,
          operation_id: 'two',
          base_revision: 2,
          start_utf16: 2,
          end_utf16: 4,
        });
        expect(await call('text_read', target, restricted)).toMatchObject({
          plain_text: 'a[REDACTED]b',
          redacted: true,
        });
        expect(await call('text_search', { query: 'Ω' }, restricted)).toEqual({ results: [] });
        expect(await call('text_search', { query: 'Ω' })).toMatchObject({
          results: [{ plain_text: edit.text }],
        });
        for (const afterSeq of [0, 1])
          expect(JSON.stringify(await store.pullSync(restricted, { afterSeq }))).not.toMatch(
            /Ω|Ψ|χ|anchor_json|snapshot_bytes/,
          );
        await expect(
          call('text_patch', { ...edit, operation_id: 'strip', base_revision: 3, end_utf16: 4 }, restricted),
        ).rejects.toMatchObject({ status: 403 });
        const publicSpan = await call('text_promote', {
          ...promote,
          operation_id: 'public',
          base_revision: 3,
          start_utf16: 0,
          end_utf16: 1,
          is_secret: false,
          label: 'public',
        });
        const afterSeq = store.syncSeq!;
        for (const caller of [auth, restricted]) {
          const page = await store.pullSync(
            { ...caller, excludedEntityIds: [String(publicSpan.span_entity_id)] },
            { afterSeq: 1 },
          );
          expect(page).toMatchObject({
            mode: 'delta',
            nextSeq: afterSeq,
            entries: expect.arrayContaining([
              expect.objectContaining({
                recordKind: 'text_stream',
                payload: expect.objectContaining({ plain_text: '[REDACTED][REDACTED]b', spans: [] }),
              }),
            ]),
          });
          expect(JSON.stringify(page)).not.toContain(publicSpan.span_id);
          expect(JSON.stringify(page)).not.toContain(publicSpan.span_entity_id);
        }
        await call('entity_update', {
          operation_id: 'hide',
          entity_id: publicSpan.span_entity_id,
          base_revision: 1,
          is_secret: true,
        });
        expect(await call('text_read', target, restricted)).toMatchObject({
          plain_text: '[REDACTED][REDACTED]b',
        });
        await expect(
          call('text_patch', { ...edit, operation_id: 'bypass', base_revision: 4, end_utf16: 1 }, restricted),
        ).rejects.toMatchObject({ status: 403 });
        const delta = await store.pullSync(restricted, { afterSeq });
        expect(delta).toMatchObject({
          entries: expect.arrayContaining([
            expect.objectContaining({
              recordKind: 'text_stream',
              payload: expect.objectContaining({ plain_text: '[REDACTED][REDACTED]b' }),
            }),
          ]),
        });
        const another = { entity_id: other.entity_id };
        await call('text_patch', { ...edit, ...another, operation_id: 'seed', text: 'aΩb' });
        await call('text_promote', { ...promote, ...another, operation_id: 'mark', end_utf16: 2 });
        await call('text_promote', {
          ...promote,
          ...another,
          operation_id: 'cover',
          start_utf16: 0,
          label: 'Ω',
          is_secret: false,
          base_revision: 2,
        });
        // A binary update that strips a mark and edits a different character
        // must not count as an authorized deletion of the marked character.
        const { snapshot } = await store.text.snapshot(auth, String(other.entity_id));
        const raw = new LoroDoc();
        raw.configDefaultTextStyle({ expand: 'none' });
        raw.import(snapshot!);
        const content = raw.getText('content');
        const secret = content.toDelta().find((run) => run.insert === 'Ω')!;
        const key = Object.keys(secret.attributes!).find((k) => !content.toDelta()[0]?.attributes?.[k])!;
        content.unmark({ start: 1, end: 2 }, key);
        content.insert(3, '!');
        const binary = (bytes: Uint8Array) =>
          store.transaction((tx) =>
            tx.text.edit(auth, {
              entity_id: String(other.entity_id),
              operation_id: 'erase',
              bytes,
            }),
          );
        await expect(binary(raw.export({ mode: 'snapshot' }))).rejects.toMatchObject(pending);
        content.free();
        raw.free();
        const peer = loroEngine.create(snapshot);
        const version = peer.version();
        peer.replace(1, 2, '');
        await binary(peer.exportUpdate(version));
        peer.dispose();
        const clean = await call('text_read', another, restricted);
        expect(clean).toMatchObject({ plain_text: 'ab', spans: [{ label: '' }] });
        expect(JSON.stringify(clean)).not.toContain('Ω');
        expect(await call('text_read', { ...another, streamer_mode: true })).toEqual(clean);
        expect(JSON.stringify(await store.pullSync(restricted, { afterSeq: 0 }))).not.toContain('Ω');
        const remove = () =>
          call('entity_delete', { ...target, operation_id: 'delete', base_revision: 1 }, restricted);
        const original = (
          await db.query('SELECT snapshot_bytes FROM entity_text_streams WHERE entity_id=$1', [entity_id])
        ).rows[0].snapshot_bytes;
        await db.query(
          'UPDATE entity_text_streams SET snapshot_bytes=(SELECT snapshot_bytes FROM entity_text_streams WHERE entity_id=$1) WHERE entity_id=$2',
          [other.entity_id, entity_id],
        );
        const rebuild = () => call('text_patch', { ...edit, operation_id: 'rebuild', base_revision: 4 });
        await expect(rebuild()).rejects.toMatchObject(pending);
        await expect(remove()).rejects.toMatchObject(pending);
        await db.query(
          'UPDATE entity_text_streams s SET projection_digest=i.digest FROM text_projection_integrity i WHERE s.entity_id=i.entity_id',
        );
        await expect(rebuild()).rejects.toMatchObject(pending);
        await db.query('UPDATE entity_text_streams SET snapshot_bytes=$1 WHERE entity_id=$2', [
          original,
          entity_id,
        ]);
        await db.query(
          'UPDATE entity_text_streams s SET projection_digest=i.digest FROM text_projection_integrity i WHERE s.entity_id=i.entity_id',
        );
        for (const status of ['pending', 'error']) {
          await db.query('UPDATE entity_text_streams SET projection_status=$1', [status]);
          await expect(remove()).rejects.toMatchObject(pending);
        }
        await db.query(
          "UPDATE entity_text_streams SET projection_status='ready',accepted_revision=accepted_revision+1",
        );
        await expect(remove()).rejects.toMatchObject(pending);
        await expect(call('text_read', target)).rejects.toMatchObject(pending);
        await db.query('UPDATE entity_text_streams SET accepted_revision=projected_revision');
        await db.query('DELETE FROM entity_text_spans WHERE is_secret');
        await expect(remove()).rejects.toMatchObject(pending);
        await expect(
          call(
            'entity_update',
            { ...target, operation_id: 'update', base_revision: 1, sync_policy: 'lazy' },
            restricted,
          ),
        ).rejects.toMatchObject(pending);
        await expect(call('text_search', { query: 'Ω' }, restricted)).rejects.toMatchObject(pending);
        await expect(store.pullSync(restricted, { afterSeq: 0 })).rejects.toMatchObject(pending);
        await expect(call('text_read', target)).rejects.toMatchObject(pending);
      } finally {
        await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      }
    },
  );
});
