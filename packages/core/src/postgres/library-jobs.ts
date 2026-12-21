import { checkCandy, finishCandy, candyGate } from './playbooks-candy.ts';
import { z } from 'zod';
import {
  ActionForbiddenError,
  ActionNotFoundError,
  generatedImage,
  passesCanary,
  stepCandy,
  visualMeta,
  type LibraryProvider,
  type LibraryItem,
  type PrivateAsset,
} from '../index.ts';
import { requireMatch, type Document, type LibraryGraph } from './library-graph.ts';
import { audit, book, requireAdmin } from './library-candy.ts';
import { asset, document } from './library-ingest.ts';
import { indexVector, space, vector } from './library-search.ts';

type Transaction = <T>(fn: (g: LibraryGraph) => Promise<T>) => Promise<T>;
interface Job {
  runtime_plan?: unknown;
  entity_id: string;
  job_id: string;
  kind: 'generate' | 'canary' | 'enrich';
  generation: string;
  model: string;
  policy_revision: string;
  reserved: string;
  document_revision: string;
  created_at: Date;
  attempt: string;
}
const text = z
  .string()
  .min(1)
  .max(32768)
  .refine((t) => !t.includes('\0'));
const transcript = z.strictObject({ text, language: z.string().min(1).max(64) });
const ideas = z
  .array(z.strictObject({ text, turn_ids: z.array(z.uuid()).min(1).max(128) }))
  .min(1)
  .max(32);
type Facts = {
  voice?: z.output<typeof transcript>;
  visual?: LibraryItem['visual'];
  ideas?: z.output<typeof ideas>;
};
async function snapshot(g: LibraryGraph, p: LibraryProvider, job: Job, claiming = false) {
  if (!p.enabled() || !(await p.consent?.(g.auth))) throw new ActionForbiddenError();
  const doc = job.kind !== 'canary' ? await g.document(job.entity_id) : undefined;
  if (doc) requireMatch(doc.generation, job.generation);
  let config;
  if (job.kind !== 'enrich') {
    config = await book(g);
    if (!config) throw new ActionNotFoundError();
    requireMatch(config.state.revision, Number(job.policy_revision));
    if (job.kind === 'canary') {
      await requireAdmin(p, g);
      requireMatch(config.state.trial, job.generation);
      requireMatch(config.state.candidate, job.model);
    } else {
      requireMatch(doc?.item.revision, Number(job.document_revision));
      requireMatch(config.state.active_model_id, job.model);
      if (doc?.item.candy?.locked) throw new ActionForbiddenError();
    }
  }
  if (
    !(
      await g.db.query(
        `SELECT 1 FROM source_jobs WHERE tenant_id=$1 AND job_id=$2 AND state='running'
        AND started_at=$3::timestamptz
        AND (kind<>'enrich' OR started_at >= clock_timestamp()-interval '5 minutes')`,
        [g.tenant, job.job_id, job.attempt],
      )
    ).rowCount
  )
    throw new ActionForbiddenError();
  const plan = config ? await checkCandy(g, p, job, claiming) : undefined;
  return { doc, config, plan };
}
async function claim(g: LibraryGraph, p: LibraryProvider, id: string) {
  const { actorId, connection, credentialEpoch } = g.auth;
  // Keep Postgres microseconds intact. A reclaimed job keeps its public ID,
  // but only the current start timestamp may dispatch or commit.
  const job = (
    await g.db.query<Job>(
      `UPDATE source_jobs SET state='running',started_at=clock_timestamp()
    WHERE tenant_id=$1 AND job_id=$2 AND actor_id=$3 AND connection_id=$4 AND epoch=$5
    AND kind IN ('canary','generate','enrich') AND (state='pending' OR (kind='enrich' AND state='running'
      AND coalesce(started_at,created_at) < clock_timestamp()-interval '5 minutes'))
    RETURNING *,started_at::text AS attempt`,
      [g.tenant, id, actorId, connection.id, credentialEpoch],
    )
  ).rows[0];
  if (!job) return;
  const { doc, config } = await snapshot(g, p, job, true);
  const turns =
    doc?.item.kind === 'conversation'
      ? (await g.children(doc.entity_id)).filter((d) => d.item.kind === 'turn')
      : [];
  if (doc?.item.kind === 'conversation') requireMatch(turns.length, doc.item.source_ids.length);
  return { job, doc, config, turns };
}
async function visualClaim(g: LibraryGraph, doc: Document, id: string) {
  const row = (
    await g.db.query(
      `INSERT INTO visual_cache(tenant_id,digest,claim,expires_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '2 minutes')
    ON CONFLICT(tenant_id,digest) DO UPDATE SET claim=excluded.claim,expires_at=excluded.expires_at,facts=NULL
    WHERE visual_cache.expires_at<clock_timestamp() RETURNING claim`,
      [g.tenant, doc.digest, id],
    )
  ).rows[0];
  if (row) return { owned: true };
  const cached = (
    await g.db.query('SELECT facts FROM visual_cache WHERE tenant_id=$1 AND digest=$2', [
      g.tenant,
      doc.digest,
    ])
  ).rows[0];
  return { owned: false, facts: cached?.facts };
}

export async function processJob(tx: Transaction, p: LibraryProvider, id: string) {
  const claimed = await tx((g) => claim(g, p, id));
  if (!claimed) return;
  const { job, doc, config, turns } = claimed;
  const check = () =>
    tx(async (g) => {
      await snapshot(g, p, job);
      return g.tenant;
    });
  const authorize = async () => {
    await check();
  };
  const facts: Facts = {};
  const s = space(p);
  const vectors = new Map<string, string>();
  let result: unknown,
    failed = false,
    ownsCache = false;
  async function embed(key: string, input: { text: string } | { image: PrivateAsset }) {
    if (!s || ('image' in input && s.dimensions !== 512)) return;
    await check();
    try {
      vectors.set(key, vector(await p.embed!(input, s.model, authorize), s.dimensions));
    } catch {
      if (doc?.item.kind === 'text' || doc?.item.verified_at) failed = true;
    }
  }
  try {
    if (config) {
      const canary = job.kind === 'canary';
      if (Date.now() - job.created_at.getTime() > 300000) throw Error('Expired');
      const prompt = canary
        ? 'A single blue circle on a transparent background'
        : config.policy.prompt +
          '\n' +
          (doc!.item.text || JSON.stringify(doc!.item.visual ?? {})).slice(0, 4096);
      result = await p.generate!(
        {
          tenantId: await check(),
          model: job.model,
          prompt,
          canary,
          maxCostMicros: Number(job.reserved),
          jobId: id,
        },
        authorize,
      );
      failed = !passesCanary(result, config.policy);
    } else if (doc) {
      switch (doc.item.kind) {
        case 'voice':
          facts.voice = transcript.parse(
            await p.transcribe!(asset(doc, await check(), 'original'), authorize),
          );
          await embed('self', { text: facts.voice.text });
          break;
        case 'image': {
          const image = asset(doc, await check(), 'original');
          const cache = await tx(async (g) => {
            await snapshot(g, p, job);
            return visualClaim(g, doc, id);
          });
          ownsCache = cache.owned;
          if (ownsCache) {
            await check();
            facts.visual = visualMeta.parse(await p.visual!(image, authorize));
          } else {
            let cached = cache.facts;
            for (let retry = 0; !cached && retry < 10; retry++) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              cached = await tx(async (g) => {
                await snapshot(g, p, job);
                return (
                  await g.db.query('SELECT facts FROM visual_cache WHERE tenant_id=$1 AND digest=$2', [
                    g.tenant,
                    doc.digest,
                  ])
                ).rows[0]?.facts;
              });
            }
            facts.visual = visualMeta.parse(cached);
          }
          await embed('self', { image });
          break;
        }
        case 'conversation': {
          await check();
          facts.ideas = ideas.parse(
            await p.distill!(
              turns.map((t) => ({ id: t.entity_id, role: t.item.role!, text: t.item.text })),
              authorize,
            ),
          );
          const ids = new Set(turns.map((t) => t.entity_id));
          if (facts.ideas.some((i) => i.turn_ids.some((t) => !ids.has(t)))) throw Error('Unknown turn');
          for (const [index, idea] of facts.ideas.entries()) await embed(String(index), { text: idea.text });
          break;
        }
        default:
          await embed('self', { text: doc.item.text.slice(0, 32768) });
      }
    }
  } catch {
    failed = true;
  }
  await tx(async (g) => {
    const { doc: current, config: live, plan } = await snapshot(g, p, job);
    if (live) {
      const { state, policy } = live;
      if (Date.now() - job.created_at.getTime() > 300000 || !passesCanary(result, policy)) failed = true;
      if (plan) await finishCandy(g, plan, failed, result);
      if (!failed) state.spent_micros -= Number(job.reserved) - generatedImage.parse(result).costMicros;
      if (job.kind === 'canary') {
        const next = stepCandy(state, {
          type: 'complete',
          trial: job.generation,
          model: job.model,
          pass: !failed,
        });
        Object.assign(state, next);
        state.revision = await g.advance(state.entity_id, state.revision);
        await audit(g, state, failed ? 'canary_failed' : 'switch', job.model);
      } else {
        if (!failed && current) {
          current.candy_asset = {
            tenantId: g.tenant,
            sha256: generatedImage.parse(result).sha256,
            mime: 'image/png',
          };
          current.item.candy = { locked: false, private_asset: true, material: current.item.candy?.material };
          current.item.revision = await g.advance(current.entity_id, current.item.revision);
          await g.trait(current.entity_id, '#candy', current.item.candy);
          await g.save(current);
        }
        await audit(g, state, failed ? 'generation_failed' : 'generated', job.model);
      }
    } else if (current) {
      if (ownsCache) {
        const saved = await g.db.query(
          failed
            ? 'DELETE FROM visual_cache WHERE tenant_id=$1 AND digest=$2 AND claim=$3'
            : "UPDATE visual_cache SET facts=$4,expires_at=clock_timestamp()+interval '1 day' WHERE tenant_id=$1 AND digest=$2 AND claim=$3",
          failed ? [g.tenant, current.digest, id] : [g.tenant, current.digest, id, facts.visual],
        );
        requireMatch(saved.rowCount, 1);
      }
      if (!failed) {
        const sensor =
          ({ image: 'vlm', voice: 'whisper', conversation: 'distill' } as Record<string, string>)[
            current.item.kind
          ] ?? 'embedding';
        if (facts.voice && facts.voice.text !== current.item.text)
          await g.db.query('DELETE FROM source_vectors WHERE tenant_id=$1 AND entity_id=$2', [
            g.tenant,
            current.entity_id,
          ]);
        Object.assign(
          current.item,
          {
            source_sensor_id: sensor,
            verified_at: new Date().toISOString(),
            stale_after: new Date(Date.now() + 86400000).toISOString(),
          },
          facts.voice,
        );
        if (facts.voice) await g.trait(current.entity_id, '#transcript', facts.voice, sensor);
        if (facts.visual) {
          current.item.visual = facts.visual;
          await g.trait(current.entity_id, '#visual-meta', facts.visual, sensor);
        }
        if (facts.ideas) {
          for (const child of await g.children(current.entity_id)) {
            if (child.item.kind !== 'idea') continue;
            await g.db.query('UPDATE source_documents SET active=false WHERE tenant_id=$1 AND entity_id=$2', [
              g.tenant,
              child.entity_id,
            ]);
            await g.writer.deleteAndLog(g.auth, id, { entity_id: child.entity_id });
          }
          for (const [index, idea] of facts.ideas.entries()) {
            const entity_id = await g.create();
            const child = document(
              {
                entity_id,
                revision: 1,
                status: 'ready',
                kind: 'idea',
                text: idea.text,
                source_ids: [...new Set(idea.turn_ids)],
              },
              current.entity_id,
              turns.length + index,
            );
            await g.save(child);
            for (const turn of child.item.source_ids) await g.edge(entity_id, turn, 'derived_from');
            if (s && vectors.has(String(index))) await indexVector(g, child, s, vectors.get(String(index))!);
          }
        }
        if (s && vectors.has('self')) await indexVector(g, current, s, vectors.get('self')!);
      }
      current.item.status = failed ? 'failed' : 'ready';
      current.item.revision = await g.advance(current.entity_id, current.item.revision);
      await g.save(current);
    }
    const done = await g.db.query(
      `UPDATE source_jobs SET state=$3 WHERE tenant_id=$1 AND job_id=$2
       AND state='running' AND started_at=$4::timestamptz
       AND (kind<>'enrich' OR started_at >= clock_timestamp()-interval '5 minutes')`,
      [g.tenant, id, failed ? 'failed' : 'ready', job.attempt],
    );
    requireMatch(done.rowCount, 1);
    if (plan) await candyGate(g, p);
    if (!p.enabled() || !(await p.consent?.(g.auth))) throw new ActionForbiddenError();
  });
}
