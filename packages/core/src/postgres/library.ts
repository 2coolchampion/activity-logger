import { workspaceList, workspaceValidate, workspaceChoices } from './workspace.ts';
import type { Client } from 'pg';
import {
  canonicalJson,
  ActionError,
  ActionForbiddenError,
  ActionNotFoundError,
  ActionValidationError,
  satisfiesScopes,
  type ReplayMeta,
  type ActionAuthContext,
  type ActionContext,
  type LibraryRequest,
  type LibraryProvider,
  type LibraryStore,
  type MediaVariant,
} from '../index.ts';
import type { PostgresActionStore } from './index.ts';
import { lockSequence, type SyncWriter } from './sync-write.ts';
import { LibraryGraph, permitted, requireMatch, visibility } from './library-graph.ts';
import { changeCandy, control, requireAdmin } from './library-candy.ts';
import { asset, stage, ingest, refresh, backfill, upload } from './library-ingest.ts';
import { candyGate } from './playbooks-candy.ts';
import { trace } from './playbooks-trace.ts';
import { processJob } from './library-jobs.ts';
import { search, space, vector } from './library-search.ts';

// waitUntil may end without a final transaction. Surface a retryable state
// on the next authorized read without letting a read mutate the journal.
const status = `CASE WHEN d.item->>'status'='pending' AND NOT EXISTS (
  SELECT FROM source_jobs j WHERE j.tenant_id=d.tenant_id AND j.entity_id=d.entity_id
    AND j.generation=d.generation AND j.kind='enrich' AND j.state IN ('pending','running')
    AND coalesce(j.started_at,j.created_at) >= clock_timestamp()-interval '5 minutes'
) THEN jsonb_set(d.item,'{status}','"failed"') ELSE d.item END AS item`;

const adminActions = ['candy_configure', 'candy_propose', 'candy_rollback'];
export function libraryStore(db: Client, store: PostgresActionStore, writer: SyncWriter, p: LibraryProvider) {
  function check(auth: ActionAuthContext) {
    if (
      !p.enabled() ||
      auth.revokedAtMs !== null ||
      (auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now())
    )
      throw new ActionForbiddenError();
  }
  async function graph(auth: ActionAuthContext, operation: string) {
    check(auth);
    await lockSequence(db, auth.tenantId);
    return new LibraryGraph(db, auth, operation, store, writer);
  }
  async function transaction<T>(
    auth: ActionAuthContext,
    id: string,
    write: boolean,
    fn: (g: LibraryGraph) => Promise<T>,
  ) {
    return store.transaction(async () => {
      const verified = await store.verifyConnectionPolicy(auth);
      if (!satisfiesScopes(verified.scopes, write ? ['graph:read', 'graph:write'] : ['graph:read']))
        throw new ActionForbiddenError();
      const result = await fn(await graph(verified, id));
      check(verified);
      return result;
    });
  }
  async function dispatch({ name, input: i }: LibraryRequest, g: LibraryGraph, prepared?: unknown) {
    if (name === 'workspace_list') return workspaceList(db, g.auth, i);
    if (name === 'workspace_validate') return workspaceValidate(db, g.auth, i);
    if (name === 'workspace_choices') return workspaceChoices(db, g.auth, i);
    if (name === 'media_stage') return stage(g, p, i);
    if (name === 'import_text' || name === 'import_chat' || name === 'media_finalize')
      return ingest(g, p, i, prepared);
    if (name === 'hybrid_search' || name === 'recommend') return search(g, p, i, prepared);
    if (
      name === 'candy_status' ||
      name === 'candy_configure' ||
      name === 'candy_propose' ||
      name === 'candy_rollback'
    )
      return control(g, p, name, i);
    if (name === 'source_list') {
      const limit = Number(i.limit);
      const { rows } = await db.query(
        visibility(false, true) +
          ` SELECT ${status} FROM permitted d WHERE ($3::uuid IS NULL OR entity_id>$3)
        ORDER BY entity_id LIMIT $4`,
        [...g.permissions, i.after, limit + 1],
      );
      return {
        items: rows.slice(0, limit).map((r) => r.item),
        next: rows.length > limit ? rows[limit - 1]!.item.entity_id : null,
      };
    }
    if (name === 'enrichment_retry' && i.text_revision)
      return backfill(g, p, String(i.entity_id), Number(i.base_revision), Number(i.text_revision));
    if (name === 'source_get') {
      const row = (
        await db.query(permitted + ` SELECT ${status} FROM permitted d WHERE entity_id=$3`, [
          ...g.permissions,
          i.entity_id,
        ])
      ).rows[0];
      if (!row) throw new ActionNotFoundError();
      return { item: row.item, children: (await g.children(i.entity_id)).map((c) => c.item) };
    }
    const doc = await g.document(String(i.entity_id));
    if (name === 'media_read') {
      if (!p.read) throw new ActionForbiddenError();
      const variant = i.variant;
      return p.read({ ...asset(doc, g.tenant, variant), entityId: doc.entity_id, variant });
    }
    requireMatch(doc.item.revision, i.base_revision);
    if (name === 'candy_generate') return changeCandy(g, p, doc, {}, true);
    if (name === 'candy_set') return changeCandy(g, p, doc, i, false);
    if (name === 'enrichment_retry') {
      if (doc.parent_id) throw new ActionValidationError();
      if (!(await p.consent?.(g.auth))) throw new ActionForbiddenError();
      doc.item.revision = await g.advance(doc.entity_id, doc.item.revision);
      return refresh(g, p, doc);
    }
    throw new ActionNotFoundError();
  }
  return {
    async prepare(name: string, i: Record<string, unknown>, auth: ActionAuthContext) {
      check(auth);
      // Do not hold the graph sequence or a policy lock while verifying a
      // large upload or waiting on the query embedding provider.
      const verified = await store.transaction(async () => {
        const caller = await store.verifyConnectionPolicy(auth);
        if (
          !satisfiesScopes(
            caller.scopes,
            name === 'media_finalize' ? ['graph:write', 'media:write'] : ['graph:read'],
          )
        )
          throw new ActionForbiddenError();
        return caller;
      });
      check(verified);
      if (name === 'media_finalize') {
        if (!p.finalize) throw new ActionForbiddenError();
        const intent = await store.transaction(async () => {
          if (await store.lockOperation(auth.tenantId, String(i.operation_id))) return;
          const row = (
            await db.query(
              `SELECT * FROM media_staging WHERE tenant_id=$1 AND upload_id=$2
            AND actor_id=$3 AND connection_id=$4`,
              [verified.tenantId, i.upload_id, verified.actorId, verified.connection.id],
            )
          ).rows[0];
          if (row?.attached_to) return;
          return upload(row);
        });
        if (!intent) return;
        check(verified);
        try {
          await p.finalize(intent);
        } catch {
          throw new ActionValidationError();
        }
        return canonicalJson(intent);
      }
      const s = space(p);
      if (s && (await p.consent?.(verified))) {
        check(verified);
        try {
          const authorize = () =>
            transaction(auth, '', false, async (g) => {
              if (!(await p.consent?.(g.auth))) throw new ActionForbiddenError();
            });
          const value = vector(await p.embed!({ text: String(i.query) }, s.model, authorize), s.dimensions);
          return { space: JSON.stringify(s), value };
        } catch {
          return;
        }
      }
    },
    async run(name: string, i: Record<string, unknown>, ctx: ActionContext) {
      try {
        const g =
          name === 'media_stage'
            ? new LibraryGraph(db, ctx.auth, String(i.operation_id), store, writer)
            : await graph(ctx.auth, String(i.operation_id ?? ''));
        check(ctx.auth);
        // The action registry validated this pair with the selected schema.
        const result = await dispatch({ name, input: i } as LibraryRequest, g, ctx.prepared);
        if (i.operation_id && 'entity_id' in result && !adminActions.includes(name)) {
          const doc = await g.document(String(result.entity_id));
          ctx.replayMeta = { sourceGeneration: doc.generation, entityIds: [doc.entity_id] };
        }
        check(ctx.auth);
        return result;
      } catch (e) {
        if (e instanceof ActionError) throw e;
        // Existing HTTP clients receive this error code on a failed library operation.
        throw new ActionError(503, 'phase2_unavailable', 'Operation unavailable.');
      }
    },
    async replay(
      name: string,
      receipt: Record<string, unknown>,
      auth: ActionAuthContext,
      meta?: ReplayMeta | null,
    ) {
      const g = await graph(auth, '');
      if ((name === 'candy_propose' || name === 'candy_generate') && typeof receipt.job_id === 'string') {
        const job = (
          await db.query('SELECT runtime_plan FROM source_jobs WHERE tenant_id=$1 AND job_id=$2', [
            g.tenant,
            receipt.job_id,
          ])
        ).rows[0];
        if (job?.runtime_plan) {
          await candyGate(g, p);
          const prior = await trace(g, receipt.job_id);
          if (!prior.valid || !prior.owned) return false;
        } else if (await p.playbooksEnabled?.(g.auth)) return false;
      }
      if (adminActions.includes(name)) {
        await requireAdmin(p, g);
        await g.allowed(String(receipt.entity_id));
      } else {
        const doc = await g.document(String(receipt.entity_id));
        if (meta?.sourceGeneration !== doc.generation) return false;
      }
      return true;
    },
    process(auth: ActionAuthContext, id: string) {
      return processJob((fn) => transaction(auth, id, true, fn), p, id);
    },
    resolve(auth: ActionAuthContext, id: string, variant: MediaVariant) {
      return transaction(auth, '', false, async (g) => asset(await g.document(id), g.tenant, variant));
    },
  } satisfies LibraryStore & Record<string, unknown>;
}
