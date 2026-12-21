import { test, expect } from 'vitest';
import fc from 'fast-check';
import { z } from 'zod';
import {
  stepCandy,
  initialCandy,
  passesCanary,
  sanitizeCandySvg,
  type CandyEvent,
  type CandyState,
  actionRegistry,
  listAuthorizedActions,
  libraryActionModule,
  reciprocalRankFusion,
  recallGate,
  type RetrievalTrial,
} from '../src/index.ts';
import { rankCandidates } from '../src/layout/ranker.ts';
import { runCli } from '../src/cli/index.ts';

test.each([
  ['image/png', 20_000_000, true],
  ['image/jpeg', 20_000_001, false],
  ['image/png', 33_554_432, false],
  ['audio/mp4', 20_000_001, true],
  ['audio/x-m4a', 33_554_432, true],
  ['audio/mp4', 33_554_433, false],
])('media_stage validates %s at %i bytes', (mime, size, accepted) => {
  const schema = actionRegistry.get('media_stage')!.inputSchema;
  const input = { operation_id: crypto.randomUUID(), sha256: 'a'.repeat(64), mime, size };
  expect(schema.safeParse(input).success).toBe(accepted);
});

test('strict discoverable actions and isolated media consent', async () => {
  for (const a of libraryActionModule.actions) {
    expect(actionRegistry.get(a.name)).toBe(a);
    expect(z.toJSONSchema(a.inputSchema).additionalProperties).toBe(false);
    expect(z.toJSONSchema(a.outputSchema).additionalProperties).toBe(false);
    expect(a.sensitivity).toBe('secret-aware');
  }
  expect(listAuthorizedActions(actionRegistry, ['media:write']).map((a) => a.name)).toEqual(['media_stage']);
  expect(listAuthorizedActions(actionRegistry, ['graph:write']).map((a) => a.name)).not.toContain(
    'media_finalize',
  );
  const lines: string[] = [];
  async function cli(result: unknown, input: unknown) {
    return runCli(['invoke', 'hybrid_search', '--input', JSON.stringify(input)], {
      token: 'fixture',
      baseUrl: 'https://local.invalid',
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
      fetch: async (url, init) => {
        expect(String(url)).toMatch(/actions\/hybrid_search$/);
        expect(new Headers(init?.headers).get('X-Action-Transport')).toBe('cli');
        return Response.json(result);
      },
    });
  }
  expect(await cli({ hits: [] }, { query: 'hr' })).toBe(0);
  expect(await cli({ hits: [], private: 'raw' }, { query: 'hr' })).toBe(1);
  expect(await cli({ hits: [] }, { query: 'hr', unexpected: true })).toBe(1);
  expect(lines.join('')).not.toContain('raw');
});

test('RRF ties and missing vector parity, recommendations preserve proximity', () => {
  expect(reciprocalRankFusion(['b', 'a', 'a'], ['a', 'b']).map((r) => r.id)).toEqual(['a', 'b']);
  expect(reciprocalRankFusion(['b', 'a'], [])).toEqual(reciprocalRankFusion(['b', 'a']));
  const rank = (similarity?: number) =>
    rankCandidates({
      items: [
        { entityId: 'a', kind: 'note' },
        { entityId: 'b', kind: 'note', similarity },
        { entityId: 'c', kind: 'note' },
      ],
      focusIds: ['focus'],
      edges: [{ from: 'focus', to: 'c' }],
      nowMs: 1,
      coOpenAffinities: [],
    });
  expect(rank().map((i) => i.entityId)).toEqual(['c', 'a', 'b']);
  expect(rank(1).map((i) => i.entityId)).toEqual(['c', 'b', 'a']);
  expect(rank(NaN).map((i) => i.score)).toEqual(rank().map((i) => i.score));
});

test('recall@5 blocks missing groups, below 80% and lexical regressions', () => {
  const rows: RetrievalTrial[] = (['hr', 'en', 'code', 'visual'] as const).map((group) => ({
    group,
    relevant: ['a', 'b', 'c', 'd', 'e'],
    hybrid: ['a', 'b', 'c', 'd', 'x', 'e'],
    lexical: ['a', 'b', 'c'],
  }));
  expect(recallGate(rows).pass).toBe(true);
  expect(recallGate(rows.slice(1)).pass).toBe(false);
  rows[0]!.lexical = rows[0]!.relevant;
  expect(recallGate(rows).pass).toBe(false);
  rows[0]!.lexical = [];
  rows[0]!.hybrid = ['a'];
  expect(recallGate(rows).pass).toBe(false);
});

test('closed SVG grammar refuses active and external inputs', () => {
  expect(sanitizeCandySvg('<svg><path d="M1 1 L9 9"/></svg>')).toContain('xmlns=');
  for (const svg of [
    '<svg onload="x"/>',
    '<svg><foreignObject/></svg>',
    '<svg><script/></svg>',
    '<svg><use href="#other"/></svg>',
    '<svg fill="url(http://x)"/>',
    '<svg></svg><svg/>',
    '<svg><path d="x" style="opacity:0"/></svg>',
    '<svg><g></svg>',
  ]) {
    expect(() => sanitizeCandySvg(svg)).toThrow();
  }
});

const events: CandyEvent[] = [{ type: 'rollback' }];
for (const model of ['a', 'b', initialCandy.active_model_id])
  for (const trial of ['1', '2']) {
    events.push(
      { type: 'propose', model, trial },
      { type: 'complete', trial, model, pass: true },
      { type: 'complete', trial, model, pass: false },
    );
  }
function verifiedStep(s: CandyState, e: CandyEvent) {
  const n = stepCandy(s, e);
  if (n.active_model_id !== s.active_model_id) {
    if (e.type === 'rollback') {
      expect(n.active_model_id).toBe(s.previous_model_id);
      expect(n.blocked).toBe(s.active_model_id);
    } else {
      expect(e).toEqual({ type: 'complete', trial: s.trial, model: s.candidate, pass: true });
      expect(n.previous_model_id).toBe(s.active_model_id);
    }
  }
  expect(stepCandy(n, e)).toEqual(n);
  return n;
}
test('Candy duplicate, stale and competing events, bounded reachability without deadlocks', () => {
  const queue = [initialCandy],
    seen = new Set<string>(),
    health = new Set<string>();
  while (queue.length) {
    const s = queue.shift()!,
      key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    expect(seen.size).toBeLessThan(500);
    health.add(s.health);
    const next = events.map((e) => verifiedStep(s, e)).filter((n) => n !== s);
    expect(next.length).toBeGreaterThan(0);
    queue.push(...next);
  }
  expect(health).toEqual(new Set(['ready', 'pending', 'failed']));
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...events), { maxLength: 40 }), (trace) => {
      trace.reduce(verifiedStep, initialCandy);
    }),
    { numRuns: 50 },
  );
});
test('one measured transparent canary, complete metrics required', () => {
  const policy = {
    budget_micros: 10,
    max_cost_micros: 4,
    min_quality: 0.8,
    max_latency_ms: 100,
    prompt: 'fixture',
  };
  const image = {
    httpStatus: 200,
    sha256: 'a'.repeat(64),
    transparent: true,
    quality: 1,
    latencyMs: 10,
    costMicros: 3,
  };
  expect(passesCanary(image, policy)).toBe(true);
  for (const change of [
    { httpStatus: 201 },
    { transparent: false },
    { quality: undefined },
    { latencyMs: 101 },
    { costMicros: 5 },
    { quality: 0.7 },
  ]) {
    expect(passesCanary({ ...image, ...change }, policy)).toBe(false);
  }
});
