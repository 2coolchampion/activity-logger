import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { test, beforeEach, expect, vi } from 'vitest';
import {
  executeAction,
  syncActionRegistry,
  graphScopes,
  ActionForbiddenError,
  ActionConflictError,
  type ActionAuthContext,
  type Phase2Provider,
  type Phase2Item,
  recallGate,
  type RetrievalTrial,
} from '../src/index.ts';
import { cleanExpiredPublications, PostgresActionStore } from '../src/postgres/index.ts';
import { runCoreMigrations } from '../src/migrations/index.ts';

const connectionString = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
let db: Client, peer: Client, store: PostgresActionStore, auth: ActionAuthContext, p: Phase2Provider;
const png = {
  sha256: 'a'.repeat(64),
  httpStatus: 200,
  transparent: true,
  quality: 1,
  latencyMs: 50,
  costMicros: 7,
};
const captured_at = '2026-01-01T00:00:00Z';
const op = () => ({ operation_id: crypto.randomUUID() });
const source = (source_id: string) => ({ ...op(), source_id, source_version: '1', captured_at });
const policy = {
  prompt: 'fixture prompt',
  min_quality: 0.8,
  max_latency_ms: 100,
  budget_micros: 100,
  max_cost_micros: 10,
};
const vector = (index: number) => Array.from({ length: 512 }, (_, i) => Number(i === index));
async function owner(hash: string): Promise<ActionAuthContext> {
  const actor = {
    ...(await store.ensureTenantForOwner(hash)),
    actorId: hash,
    transport: 'ui' as const,
    scopes: graphScopes,
    excludedEntityIds: [],
    expiresAtMs: null,
    revokedAtMs: null,
    connection: { id: hash, ownerLabel: null, label: 'test', clientName: 'test' },
  };
  await store.upsertConnectionPolicy(actor);
  return actor;
}
beforeEach(async (ctx) => {
  const schema = 'phase2_' + crypto.randomUUID().replaceAll('-', '');
  db = new Client({ connectionString });
  peer = new Client({ connectionString });
  await Promise.all([db.connect(), peer.connect()]);
  ctx.onTestFinished(async () => {
    await peer.end();
    try {
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await db.end();
    }
  });
  await runCoreMigrations(db, { schema });
  for (const c of [db, peer]) await c.query('SET search_path TO ' + schema);
  p = {
    enabled: () => true,
    admin: async () => true,
    consent: async () => true,
    generate: vi.fn(async () => png),
    sign: async () => ({ put_url: 'https://fixture.invalid/signed', headers: {} }),
    finalize: vi.fn(async () => {}),
    visual: vi.fn(async () => ({ palette: ['blue'], style: 'pastel', composition: 'horizon' })),
    distill: async (turns) => [{ text: 'final decision', turn_ids: turns.map((t) => t.id) }],
    transcribe: async () => ({ text: 'plavo more', language: 'hr' }),
  };
  store = new PostgresActionStore(db, p);
  auth = await owner('test');
});
const call = (name: string, input: unknown = {}, actor = auth, target = store) =>
  executeAction(syncActionRegistry, name, input, actor, target);
async function processReceipt(r: Record<string, unknown>) {
  if (r.job_id) await store.processPhase2Job(auth, String(r.job_id));
}
async function attach(id: string, mime = 'image/png') {
  const { upload_id } = await call('media_stage', { ...op(), sha256: 'a'.repeat(64), size: 25, mime });
  const input = { ...source(id), upload_id };
  const r = await call('media_finalize', input);
  expect(await call('media_finalize', input)).toEqual(r);
  return r;
}
test('vector migration replay preserves entities and orders half vectors by cosine', async () => {
  const row = await call('entity_create', op());
  await db.query(await readFile(new URL('../migrations/0007_phase2.sql', import.meta.url), 'utf8'));
  expect(await call('entity_get', { entity_id: row.entity_id })).toMatchObject({ status: 'found' });
  expect(
    (
      await db.query(
        `SELECT id FROM (VALUES (1,$1::public.halfvec(512)),(2,$2::public.halfvec(512))) x(id,v)
    ORDER BY v OPERATOR(public.<=>) $2::public.halfvec`,
        [JSON.stringify(vector(0)), JSON.stringify(vector(1))],
      )
    ).rows,
  ).toEqual([{ id: 2 }, { id: 1 }]);
  expect(
    (await db.query("SELECT pg_get_indexdef('source_gemma_cosine'::regclass) AS def")).rows[0].def,
  ).toContain('hnsw');
});

test('tenant, operation and source isolation, write-only import, revision and replay fences', async () => {
  const write = { ...auth, scopes: ['graph:write'] };
  const input = { ...source('one'), text: 'foo_bar()' };
  const r = await call('import_text', input, write);
  expect(await call('import_text', { ...input, ...op() })).toEqual(r);
  await expect(call('source_list', {}, write)).rejects.toBeInstanceOf(ActionForbiddenError);
  await expect(call('import_text', { ...input, text: 'other' })).rejects.toBeInstanceOf(ActionConflictError);
  await expect(call('import_text', { ...input, ...op(), source_version: '2' })).rejects.toBeInstanceOf(
    ActionConflictError,
  );
  const other = await owner('two');
  expect(await call('hybrid_search', { query: 'foo_bar()' }, other)).toEqual({ hits: [] });
  expect(await call('hybrid_search', { query: 'foo_bar()' })).toMatchObject({
    hits: [{ entity_id: r.entity_id }],
  });
  await store.upsertConnectionPolicy({ ...auth, excludedEntityIds: [String(r.entity_id)] });
  await expect(call('import_text', input)).rejects.toThrow();
  expect(await call('source_list')).toEqual({ items: [], next: null });
  await store.revokeConnectionPolicy(auth.tenantId, auth.connection.id);
  await expect(call('source_list')).rejects.toThrow();
});

test('turn ordering, multi-source ideas and complete exclusion, invented links fail closed', async () => {
  const turns = [
    { id: '1', text: 'filler', role: 'user' },
    { id: '2', text: 'answer', role: 'assistant' },
  ];
  const r = await call('import_chat', { ...source('chat'), turns });
  await processReceipt(r);
  await processReceipt(r);
  const { children } = (await call('source_get', { entity_id: r.entity_id })) as { children: Phase2Item[] };
  expect(children.map((t) => t.text)).toEqual(['filler', 'answer', 'final decision']);
  expect(children[2]!.source_ids).toEqual(children.slice(0, 2).map((t) => t.entity_id));
  const hidden = { ...auth, excludedEntityIds: [children[1]!.entity_id] };
  expect(await call('hybrid_search', { query: 'decision' }, hidden)).toEqual({ hits: [] });
  await expect(call('source_get', { entity_id: r.entity_id }, hidden)).rejects.toThrow();
  p.distill = async () => [{ text: 'invented', turn_ids: [crypto.randomUUID()] }];
  await processReceipt(await call('import_chat', { ...source('bad'), turns }));
  expect(await call('hybrid_search', { query: 'invented' })).toEqual({ hits: [] });
});

test('one VLM per digest, independent attachments and private reads', async () => {
  const first = await attach('first');
  await processReceipt(first);
  const second = await attach('second');
  await processReceipt(second);
  expect(p.visual).toHaveBeenCalledTimes(1);
  expect(p.finalize).toHaveBeenCalledTimes(2);
  await call('entity_delete', { ...op(), entity_id: first.entity_id, base_revision: 2 });
  await expect(store.resolveMedia(auth, String(first.entity_id), 'original')).rejects.toThrow();
  expect(await store.resolveMedia(auth, String(second.entity_id), 'webp')).toMatchObject({
    mime: 'image/png',
  });
  await expect(
    store.resolveMedia(await owner('other'), String(second.entity_id), 'original'),
  ).rejects.toThrow();
  expect(JSON.stringify((await db.query('SELECT response_json FROM action_operations')).rows)).not.toContain(
    'signed',
  );
});

test('revocation, opt-out and shutdown fence provider dispatch and late delivery', async () => {
  const r = await attach('voice', 'audio/mp4');
  p.transcribe = vi.fn(async () => {
    await new PostgresActionStore(peer).revokeConnectionPolicy(auth.tenantId, auth.connection.id);
    return { text: 'hidden transcript', language: 'en' };
  });
  p.consent = async () => false;
  await expect(processReceipt(r)).rejects.toThrow();
  expect(p.transcribe).not.toHaveBeenCalled();
  p.consent = async () => true;
  await expect(processReceipt(r)).rejects.toThrow();
  expect(p.transcribe).toHaveBeenCalledTimes(1);
  await store.upsertConnectionPolicy(auth);
  expect(await call('hybrid_search', { query: 'hidden' })).toEqual({ hits: [] });
  p.enabled = () => false;
  await expect(call('source_list')).rejects.toThrow();
  await expect(store.resolveMedia(auth, String(r.entity_id), 'original')).rejects.toThrow();
});

test('concurrent generation budget, manual locks, measured switch and rollback', async () => {
  await call('candy_configure', { ...op(), base_revision: 0, policy: { ...policy, budget_micros: 10 } });
  const a = await call('import_text', { ...source('a'), text: 'shape' });
  const b = await call('import_text', { ...source('b'), text: 'shape' });
  const results = await Promise.allSettled(
    [a, b].map((r, i) =>
      call(
        'candy_generate',
        { ...op(), entity_id: r.entity_id, base_revision: 1 },
        auth,
        i ? store : new PostgresActionStore(peer, p),
      ),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const winner = results.find((r) => r.status === 'fulfilled')!.value;
  await call('candy_set', {
    ...op(),
    entity_id: winner.entity_id,
    base_revision: 2,
    catalog: 'star',
    material: 'chrome',
  });
  await expect(processReceipt(winner)).rejects.toThrow();
  expect(p.generate).not.toHaveBeenCalled();
  await call('candy_configure', { ...op(), base_revision: 1, policy });
  const propose = { ...op(), candidate: 'next', adapter: 'genai-v1beta', base_revision: 2 };
  await processReceipt(await call('candy_propose', propose));
  expect(await call('candy_status')).toMatchObject({ revision: 4, active_model_id: 'next' });
  await call('candy_rollback', { ...op(), base_revision: 4 });
  await expect(call('candy_propose', { ...propose, ...op(), base_revision: 5 })).rejects.toThrow();
  expect(await call('candy_status')).toMatchObject({ active_model_id: 'gemini-nano-banana-3' });
  expect(JSON.stringify(await store.pullSync(auth, { afterSeq: 0, includeLazy: true }))).not.toContain(
    policy.prompt,
  );
  p.admin = async () => false;
  await expect(call('candy_configure', { ...op(), base_revision: 5, policy })).rejects.toThrow();
});

test('labeled double recall@5 across modalities and lexical-only fallback', async () => {
  p.embedding = { model: '@cf/google/embeddinggemma-2', version: 'fixture', dimensions: 512 };
  p.embed = async (data) =>
    vector(
      'image' in data || data.text.includes('sky')
        ? 0
        : data.text.includes('more')
          ? 1
          : data.text.includes('decision')
            ? 2
            : 3,
    );
  const image = await attach('image'),
    voice = await attach('voice', 'audio/mp4');
  const chat = await call('import_chat', {
    ...source('dialog'),
    turns: [{ id: 'a', text: 'filler', role: 'user' }],
  });
  const code = await call('import_text', { ...source('code'), text: 'parse_json()' });
  for (const r of [voice, chat, image, code]) await processReceipt(r);
  const { children } = (await call('source_get', { entity_id: chat.entity_id })) as {
    children: Phase2Item[];
  };
  const trials: RetrievalTrial[] = [];
  for (const [group, query, id] of [
    ['hr', 'more', voice.entity_id],
    ['en', 'decision', children[1]!.entity_id],
    ['visual', 'sky', image.entity_id],
    ['code', 'parse_json()', code.entity_id],
  ] as const) {
    const ids = async () =>
      ((await call('hybrid_search', { query })).hits as Phase2Item[]).map((h) => h.entity_id);
    const hybrid = await ids();
    expect(hybrid[0]).toBe(id);
    const embed: Phase2Provider['embed'] = p.embed;
    p.embed = async () => {
      throw Error('offline');
    };
    const lexical = await ids();
    p.embed = embed;
    trials.push({ group, relevant: [String(id)], hybrid, lexical });
  }
  expect(recallGate(trials).pass).toBe(true);
});

test('anchored projection backfill masks even a one-character Span and fences stale indexes', async () => {
  const { entity_id } = await call('entity_create', op());
  await call('text_patch', {
    ...op(),
    entity_id,
    base_revision: 0,
    start_utf16: 0,
    end_utf16: 0,
    text: 'green Ω light',
  });
  await call('text_promote', {
    ...op(),
    entity_id,
    base_revision: 1,
    start_utf16: 6,
    end_utf16: 7,
    label: '#secret',
    is_secret: true,
  });
  p.embedding = { model: '@cf/google/embeddinggemma-2', version: 'fixture', dimensions: 512 };
  p.embed = vi.fn(async () => vector(0));
  const indexed = await call('enrichment_retry', { ...op(), entity_id, base_revision: 1, text_revision: 2 });
  await processReceipt(indexed);
  expect(p.embed).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(p.embed).mock.calls)).not.toContain('Ω');
  expect(JSON.stringify(await call('source_get', { entity_id }))).not.toContain('Ω');
  expect(await call('hybrid_search', { query: 'green' })).toMatchObject({ hits: [{ entity_id }] });
  await db.query('DELETE FROM entity_text_spans WHERE entity_id=$1', [entity_id]);
  expect(await call('hybrid_search', { query: 'green' })).toEqual({ hits: [] });
  await expect(call('source_get', { entity_id })).rejects.toThrow();
});

test('unsafe SVG is rejected, byte boundary and consent remain independent of graph access', async () => {
  const r = await call('import_text', { ...source('asset'), text: 'shape' });
  const set = (svg: string, base_revision: number) =>
    call('candy_set', { ...op(), entity_id: r.entity_id, svg, base_revision });
  await expect(set('<svg onload="x"/>', 1)).rejects.toThrow();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
  const atLimit = svg.replace('M0 0', 'M0 0' + ' '.repeat(8192 - svg.length));
  p.storeSvg = vi.fn(async () => {});
  await set(atLimit, 1);
  expect(p.storeSvg).not.toHaveBeenCalled();
  await set(atLimit.replace('M0', 'M0 '), 2);
  expect(p.storeSvg).toHaveBeenCalledTimes(1);
  expect(await call('source_get', { entity_id: r.entity_id })).toMatchObject({
    item: { candy: { locked: true, private_asset: true } },
  });
});

test('flags disabled in flight prevent cached delivery and late writes', async () => {
  const r = await attach('shutdown', 'audio/mp4');
  p.transcribe = async () => {
    p.enabled = () => false;
    return { text: 'late', language: 'en' };
  };
  await expect(processReceipt(r)).rejects.toThrow();
  await expect(call('source_list')).rejects.toThrow();
  p.enabled = () => true;
  expect(await call('hybrid_search', { query: 'late' })).toEqual({ hits: [] });
});

test('a manual choice made during generation wins and retains material', async () => {
  const item = await call('import_text', { ...source('shape'), text: 'shape' });
  await call('candy_configure', { ...op(), base_revision: 0, policy });
  const pending = await call('candy_generate', { ...op(), entity_id: item.entity_id, base_revision: 1 });
  p.generate = async () => {
    await call(
      'candy_set',
      { ...op(), entity_id: item.entity_id, base_revision: 2, catalog: 'manual', material: 'glass' },
      auth,
      new PostgresActionStore(peer, p),
    );
    return png;
  };
  await expect(processReceipt(pending)).rejects.toThrow();
  expect(await call('source_get', { entity_id: item.entity_id })).toMatchObject({
    item: { candy: { catalog: 'manual', locked: true, private_asset: false, material: 'glass' } },
  });
});

test('a changed upload grant cannot attach verified bytes', async () => {
  const { upload_id } = await call('media_stage', {
    ...op(),
    mime: 'image/png',
    size: 5,
    sha256: 'a'.repeat(64),
  });
  p.finalize = async () =>
    new PostgresActionStore(peer).upsertConnectionPolicy({ ...auth, scopes: ['graph:read', 'graph:write'] });
  await expect(call('media_finalize', { ...source('image'), upload_id })).rejects.toBeInstanceOf(
    ActionForbiddenError,
  );
  expect(await call('source_list')).toEqual({ items: [], next: null });
});

test('recommendations isolate model versions, source replacements and excluded neighbors', async () => {
  p.embedding = { model: '@cf/baai/bge-m3', version: 'v1', dimensions: 1024 };
  p.embed = async () => [...vector(0), ...vector(1)];
  const first = await call('import_text', { ...source('first'), text: 'foo' });
  const second = await call('import_text', { ...source('second'), text: 'bar' });
  await processReceipt(first);
  await processReceipt(second);
  const input = { entity_id: first.entity_id };
  expect(await call('recommend', input)).toMatchObject({ hits: [{ entity_id: second.entity_id }] });
  const hidden = { ...auth, excludedEntityIds: [String(second.entity_id)] };
  expect(await call('recommend', input, hidden)).toEqual({ hits: [] });
  p.embedding.version = 'v2';
  expect(await call('recommend', input)).toEqual({ hits: [] });
  p.embedding.version = 'v1';
  await call('import_text', {
    ...source('second'),
    source_version: '2',
    base_revision: 2,
    text: 'replacement',
  });
  expect(await call('recommend', input)).toEqual({ hits: [] });
  expect(await call('source_get', { entity_id: second.entity_id })).toMatchObject({
    item: { text: 'replacement' },
  });
});

test('a secret Container suppresses source, cached preview and search', async () => {
  const image = await attach('private');
  await processReceipt(image);
  const { entity_id } = await call('entity_create', op());
  await call('edge_create', {
    ...op(),
    source_id: entity_id,
    target_id: image.entity_id,
    relation_type: 'includes',
  });
  await call('entity_update', { ...op(), entity_id, base_revision: 1, is_secret: true });
  await expect(store.resolveMedia(auth, String(image.entity_id), 'webp')).rejects.toThrow();
  expect(await call('hybrid_search', { query: 'blue' })).toEqual({ hits: [] });
  expect(await call('source_list')).toEqual({ items: [], next: null });
});

test('failed canary stays on the measured model and generic writes cannot mutate policy', async () => {
  const r = await call('candy_configure', { ...op(), base_revision: 0, policy });
  await expect(
    call('trait_set', {
      ...op(),
      entity_id: r.entity_id,
      trait_name: '#policy',
      data: { ...policy, budget_micros: 200 },
    }),
  ).rejects.toBeInstanceOf(ActionForbiddenError);
  p.generate = async () => ({ ...png, transparent: false });
  const candidate = await call('candy_propose', {
    ...op(),
    candidate: 'bad',
    adapter: 'genai-v1beta',
    base_revision: 1,
  });
  await processReceipt(candidate);
  expect(await call('candy_status')).toMatchObject({
    active_model_id: 'gemini-nano-banana-3',
    health: 'failed',
    audit: expect.arrayContaining([expect.objectContaining({ event: 'canary_failed' })]),
  });
});

test('dispatch rechecks graph visibility after media preparation', async () => {
  const r = await attach('late-secret', 'audio/mp4');
  const sent = vi.fn();
  const prepared = vi.fn();
  p.transcribe = async (_, authorize) => {
    await peer.query('UPDATE entities SET is_secret=true WHERE entity_id=$1', [r.entity_id]);
    prepared();
    await authorize();
    sent();
    return { text: 'private', language: 'en' };
  };
  await expect(processReceipt(r)).rejects.toThrow();
  expect(prepared).toHaveBeenCalledOnce();
  expect(sent).not.toHaveBeenCalled();
});

test('stale running enrichment can be replayed once and the old attempt cannot finish over it', async () => {
  const r = await attach('interrupted', 'audio/mp4');
  const id = String(r.job_id);
  const other = new PostgresActionStore(peer, p);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reclaimed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  p.transcribe = async () => {
    if (++attempts === 1) {
      entered.resolve();
      await release.promise;
      return { text: 'obsolete', language: 'en' };
    }
    reclaimed.resolve();
    await finish.promise;
    return { text: 'replacement', language: 'en' };
  };
  const original = processReceipt(r);
  await Promise.race([entered.promise, original]);
  await other.processPhase2Job(auth, id);
  expect(attempts).toBe(1);
  await peer.query("UPDATE source_jobs SET started_at=now()-interval '6 minutes' WHERE job_id=$1", [id]);
  expect(await call('source_get', { entity_id: r.entity_id }, auth, other)).toMatchObject({
    item: { status: 'failed' },
  });
  expect(await call('source_list', {}, auth, other)).toMatchObject({ items: [{ status: 'failed' }] });
  const replacement = other.processPhase2Job(auth, id);
  try {
    await Promise.race([reclaimed.promise, replacement]);
    release.resolve();
    await expect(original).rejects.toThrow();
  } finally {
    release.resolve();
    finish.resolve();
    await replacement;
  }
  expect(attempts).toBe(2);
  expect(await call('source_get', { entity_id: r.entity_id })).toMatchObject({
    item: { status: 'ready', text: 'replacement' },
  });
});

test('manual retry fences the old job and retains semantic matches through failed refresh', async () => {
  p.embedding = { model: '@cf/google/embeddinggemma-2', version: 'v1', dimensions: 512 };
  p.embed = async () => vector(0);
  const first = await call('import_text', { ...source('first'), text: 'red' });
  const second = await call('import_text', { ...source('second'), text: 'blue' });
  await processReceipt(first);
  await processReceipt(second);
  const entity_id = first.entity_id;
  const refresh = await call('enrichment_retry', { ...op(), entity_id, base_revision: 2 });
  const current = await call('enrichment_retry', { ...op(), entity_id, base_revision: 3 });
  const matches = { hits: [{ entity_id: second.entity_id }] };
  expect(await call('recommend', { entity_id })).toMatchObject(matches);
  p.embed = vi.fn(async () => {
    throw Error('offline');
  });
  await processReceipt(refresh);
  expect(p.embed).not.toHaveBeenCalled();
  await processReceipt(current);
  expect(await call('source_get', { entity_id })).toMatchObject({ item: { status: 'failed' } });
  expect(await call('recommend', { entity_id })).toMatchObject(matches);
  expect(await call('recommend', { entity_id: second.entity_id })).toMatchObject({ hits: [{ entity_id }] });
});

test('new projected text keeps the locked manual image and its lineage', async () => {
  const image = await attach('manual');
  const { entity_id } = await call('entity_create', op());
  const patch = (base_revision: number) =>
    call('text_patch', { ...op(), entity_id, base_revision, start_utf16: 0, end_utf16: 0, text: 'x' });
  await patch(0);
  await call('enrichment_retry', { ...op(), entity_id, base_revision: 1, text_revision: 1 });
  const locked = await call('candy_set', {
    ...op(),
    entity_id,
    base_revision: 1,
    image_id: image.entity_id,
    material: 'glass',
  });
  await patch(1);
  await call('enrichment_retry', { ...op(), entity_id, base_revision: locked.revision, text_revision: 2 });
  expect(await call('source_get', { entity_id })).toMatchObject({
    item: { text: 'xx', candy: { locked: true, material: 'glass', private_asset: true } },
  });
  expect(await store.resolveMedia(auth, String(entity_id), 'candy')).toMatchObject({
    sha256: 'a'.repeat(64),
  });
  await expect(
    call('candy_generate', { ...op(), entity_id, base_revision: locked.revision }),
  ).rejects.toBeInstanceOf(ActionConflictError);
  await expect(
    call('source_get', { entity_id }, { ...auth, excludedEntityIds: [String(image.entity_id)] }),
  ).rejects.toThrow();
});

test('maintenance removes only proven expired publications, preserving dedup, history, Candy and live stages', async () => {
  const publishers = new Map<string, string>();
  async function stage(letter: string) {
    const sha256 = letter.repeat(64);
    const r = await call('media_stage', { ...op(), sha256, size: 25, mime: 'image/png' });
    publishers.set(sha256, String(r.upload_id));
    return r.upload_id;
  }
  await attach('shared');
  await stage('a');
  await stage('b');
  await stage('c');
  await stage('d');
  await stage('e');
  await stage('f');
  await db.query("UPDATE media_staging SET expires_at=now()-interval '2 days'");
  await stage('c');
  expect(publishers.delete('d'.repeat(64))).toBe(true);
  await db.query("UPDATE source_originals SET original=jsonb_build_object('sha256',$1::text)", [
    'e'.repeat(64),
  ]);
  await db.query("UPDATE source_documents SET candy_asset=jsonb_build_object('sha256',$1::text)", [
    'f'.repeat(64),
  ]);
  const bucket = {
    disabled: async () => true,
    publisher: async (_: string, digest: string) => publishers.get(digest) ?? null,
    remove: vi.fn(async () => {}),
  };
  await expect(
    cleanExpiredPublications(db, { ...bucket, disabled: async () => false }, true),
  ).rejects.toThrow();
  expect(await cleanExpiredPublications(db, bucket)).toEqual({ eligible: 1, removed: 0 });
  expect(bucket.remove).not.toHaveBeenCalled();
  expect(await cleanExpiredPublications(db, bucket, true)).toEqual({ eligible: 1, removed: 1 });
  expect(bucket.remove).toHaveBeenCalledExactlyOnceWith(auth.tenantId, 'b'.repeat(64));
});
