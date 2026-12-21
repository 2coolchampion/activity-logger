import { reciprocalRankFusion, type LibraryProvider, type SearchHit, type LibraryItem } from '../index.ts';
import { permitted, type LibraryGraph, type Document } from './library-graph.ts';

export function space(provider: LibraryProvider) {
  const s = provider.embedding;
  if (
    !s?.version ||
    !provider.embed ||
    !(
      (s.model === '@cf/google/embeddinggemma-2' && s.dimensions === 512) ||
      (s.model === '@cf/baai/bge-m3' && s.dimensions === 1024)
    )
  )
    return;
  return { ...s, column: s.dimensions === 512 ? 'gemma' : 'bge' };
}
export function vector(values: number[], dimensions: number) {
  if (
    !Array.isArray(values) ||
    values.length !== dimensions ||
    !values.every((n) => Number.isFinite(n) && Math.abs(n) <= 65504) ||
    !values.some((n) => Math.abs(n) > 1e-7)
  )
    throw Error('Invalid embedding');
  return JSON.stringify(values);
}
export async function indexVector(
  g: LibraryGraph,
  doc: Document,
  s: NonNullable<ReturnType<typeof space>>,
  embedding: string,
) {
  await g.db.query(
    `INSERT INTO source_vectors(tenant_id,entity_id,generation,model,version,dimensions,${s.column})
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(tenant_id,entity_id,model,version,dimensions) DO UPDATE
    SET generation=excluded.generation,${s.column}=excluded.${s.column}`,
    [g.tenant, doc.entity_id, doc.generation, s.model, s.version, s.dimensions, embedding],
  );
}

interface Search {
  query?: string;
  entity_id?: string;
  facet?: string;
  limit: number;
  include_turns?: boolean;
}
export async function search(g: LibraryGraph, p: LibraryProvider, input: Search, prepared?: unknown) {
  const s = space(p);
  const focus = input.entity_id ? await g.document(input.entity_id) : undefined;
  const query = input.query ?? focus?.item.text.slice(0, 512) ?? '';
  let embedding: string | undefined;
  if (s && p.enabled() && (await p.consent?.(g.auth))) {
    try {
      embedding = focus
        ? (
            await g.db.query(
              `SELECT ${s.column}::text AS embedding FROM source_vectors WHERE
        tenant_id=$1 AND entity_id=$2 AND generation=$3 AND model=$4 AND version=$5 AND dimensions=$6`,
              [g.tenant, focus.entity_id, focus.generation, s.model, s.version, s.dimensions],
            )
          ).rows[0]?.embedding
        : typeof prepared === 'object' &&
            prepared &&
            'space' in prepared &&
            prepared.space === JSON.stringify(s) &&
            'value' in prepared &&
            typeof prepared.value === 'string'
          ? prepared.value
          : undefined;
    } catch {
      /* Lexical retrieval remains available. */
    }
    if (!(await p.consent?.(g.auth))) embedding = undefined;
  }
  const base =
    permitted +
    `, candidates AS NOT MATERIALIZED (SELECT * FROM permitted WHERE
    ($3::boolean OR kind NOT IN ('turn','conversation')) AND entity_id IS DISTINCT FROM $4::uuid
    AND ($5::text IS NULL OR strpos(lower((item->'visual')::text),lower($5))>0))`;
  const args = [...g.permissions, !!input.include_turns, input.entity_id, input.facet];
  const lexical = (
    await g.db.query<{ entity_id: string }>(
      base +
        `
    SELECT entity_id FROM candidates,plainto_tsquery('simple',$6) q
    WHERE ($6<>'' AND (terms @@ q OR strpos(lower(searchable),lower($6))>0))
      OR ($5 IS NOT NULL AND btrim($6)='')
    ORDER BY (strpos(lower(searchable),lower($6))>0) DESC,ts_rank_cd(terms,q) DESC,entity_id LIMIT 200`,
      [...args, query],
    )
  ).rows;
  const similarities = new Map<string, number>();
  if (embedding && s) {
    const { rows } = await g.db.query(
      base +
        `
      SELECT d.entity_id,v.${s.column} OPERATOR(public.<=>) $6::public.halfvec AS distance
      FROM candidates d JOIN source_vectors v USING(tenant_id,entity_id,generation)
      WHERE v.model=$7 AND v.version=$8 AND v.dimensions=$9
      ORDER BY distance,d.entity_id LIMIT 200`,
      [...args, embedding, s.model, s.version, s.dimensions],
    );
    for (const r of rows) similarities.set(r.entity_id, Math.max(-1, Math.min(1, 1 - r.distance)));
  }
  const ranks = reciprocalRankFusion(
    lexical.map((r) => r.entity_id),
    [...similarities.keys()],
  );
  const { rows } = await g.db.query<{ item: LibraryItem }>(
    permitted + ' SELECT item FROM permitted WHERE entity_id=ANY($3::uuid[])',
    [...g.permissions, ranks.map((r) => r.id)],
  );
  const lookup = new Map(rows.map(({ item }) => [item.entity_id, item]));
  const hits: SearchHit[] = [];
  for (const { id, score } of ranks) {
    const item = lookup.get(id);
    if (!item) continue;
    hits.push({
      entity_id: id,
      revision: item.revision,
      kind: item.kind,
      snippet: item.text.slice(0, 512),
      source_ids: item.source_ids,
      score,
      similarity: similarities.get(id),
    });
    if (hits.length >= input.limit) break;
  }
  return { hits };
}
