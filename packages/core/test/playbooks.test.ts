import { test, expect } from 'vitest';
import { skillBundle } from '../src/skill.ts';
import fc from 'fast-check';
import { nextStep, verifyTrace, chooseTransition, type Plan, type Step } from '../src/playbook.ts';
import { z } from 'zod';
import {
  playbookActionModule,
  actionRegistry,
  listAuthorizedActions,
  createActionRegistry,
} from '../src/index.ts';

const meta = { name: 'example', description: 'Run: "safe" # quoted', version: '1.0', triggers: ['on'] };
test('skill bytes are stable across inode order and YAML scalars stay strings', async () => {
  const resources = ['z.md', 'A/b.sh'].map((relative_path) => ({
    relative_path,
    content: 'echo harmless\n',
  }));
  const a = await skillBundle(meta, 'Instructions', resources);
  expect(a).toEqual(await skillBundle(meta, 'Instructions', resources.toReversed()));
  expect(a.document).toContain('version: "1.0"');
  expect(a.manifest.map((f) => f.relative_path)).toEqual(['A/b.sh', 'SKILL.md', 'z.md']);
});
test.each(['../x', '/x', '%2e%2e/x', 'x\\y', 'sKill.MD', 'x/CON.txt', 'x/y.', 'x//z', 'Ａ.md', 'a/b', 'a'])(
  'rejects unsafe or conflicting path %s',
  async (relative_path) => {
    await expect(
      skillBundle(meta, 'Body', [
        { relative_path: 'A/B', content: '' },
        { relative_path, content: '' },
      ]),
    ).rejects.toThrow();
  },
);
const id = () => crypto.randomUUID();
const plan: Plan = {
  run: id(),
  operation: id(),
  scope: 'global',
  graph: 'a'.repeat(64),
  policy: 'b'.repeat(64),
  book: id(),
  executor: id(),
  sensor: id(),
  trigger: id(),
  feed: id(),
  binding: id(),
  event: 'deploy',
  rules: [{ edge: id(), priority: 1, guard: 'available' }],
  quota: 10,
  dependencies: [],
};
test('bounded DFS checks legal prefixes and deadlocks, retries never authorize two deliveries', () => {
  const terminal = new Set<string>();
  function visit(steps: Step[]) {
    expect(verifyTrace(plan, steps)).toBe(true);
    expect(steps.length).toBeLessThanOrEqual(4);
    const children = ['intent', 'dispatch', 'success', 'failure'].flatMap((k) => {
      const s = nextStep(plan, steps, k as Step['result']);
      return s ? [s] : [];
    });
    if (!children.length) terminal.add(steps.at(-1)!.result);
    for (const child of children) visit([...steps, child]);
  }
  visit([]);
  expect([...terminal].sort()).toEqual(['failure', 'success']);
  const steps: Step[] = [];
  for (const k of ['intent', 'dispatch', 'success'] as const) steps.push(nextStep(plan, steps, k)!);
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 10 }), (indices) => {
      expect(
        verifyTrace(
          plan,
          indices.map((i) => steps[i]!),
        ),
      ).toBe(indices.every((i, j) => i === j));
    }),
  );
  expect(verifyTrace({ ...plan, feed: id() }, steps)).toBe(false);
  expect(chooseTransition([...plan.rules, ...plan.rules], 10)).toBeUndefined();
});
test('The Playbook module is opt-in with strict MCP-compatible contracts', () => {
  const registry = createActionRegistry([playbookActionModule]);
  for (const action of registry.values()) {
    expect(actionRegistry.has(action.name)).toBe(false);
    expect(z.toJSONSchema(action.outputSchema)).toMatchObject({ additionalProperties: false });
    expect(z.toJSONSchema(action.inputSchema, { io: 'input' })).toMatchObject({
      additionalProperties: false,
    });
  }
  expect(listAuthorizedActions(registry, ['graph:read']).map((a) => a.name)).toContain('read_skill');
  expect(listAuthorizedActions(registry, ['graph:read']).map((a) => a.name)).not.toContain(
    'authorize_skill_deployment',
  );
});
test('pinned model, trial, age and thresholds are mandatory for promotion', () => {
  const limits = {
    model: 'candidate',
    trial: id(),
    min_quality: 0.8,
    max_latency_ms: 80,
    max_cost_micros: 10,
    expires: 500000,
  };
  const candy: Plan = {
    ...plan,
    limits,
    event: 'candidate',
    rules: [{ edge: id(), priority: 0, guard: 'genai-v1beta' }],
  };
  const steps: Step[] = [];
  for (const k of ['intent', 'dispatch'] as const) steps.push(nextStep(candy, steps, k)!);
  expect(nextStep(candy, steps, 'success')).toBeUndefined();
  const proof = {
    trial: limits.trial,
    model: 'candidate',
    at: 490000,
    httpStatus: 200 as const,
    transparent: true as const,
    quality: 1,
    latencyMs: 50,
    costMicros: 5,
  };
  for (const change of [
    { model: 'other' },
    { trial: id() },
    { at: 1 },
    { at: 500001 },
    { quality: 0.79 },
    { latencyMs: 81 },
    { costMicros: 11 },
  ])
    expect(nextStep(candy, steps, 'canary', { ...proof, ...change })).toBeUndefined();
  steps.push(nextStep(candy, steps, 'canary', proof)!);
  steps.push(nextStep(candy, steps, 'success')!);
  expect(verifyTrace(candy, steps)).toBe(true);
  expect(
    verifyTrace(
      candy,
      steps.filter((s) => s.result !== 'canary'),
    ),
  ).toBe(false);
});
test('guard priority selects the first eligible rule and ignores lower priority ties', () => {
  const low = { edge: id(), priority: 4, guard: 'always' as const };
  const exhausted = { edge: id(), priority: 0, guard: 'exhausted' as const };
  expect(chooseTransition([low, exhausted, low], 0)).toEqual(exhausted);
  expect(chooseTransition([exhausted, low], 1)).toEqual(low);
  expect(chooseTransition([exhausted], 1)).toBeUndefined();
});
test('metadata injection and the combined UTF-8 byte ceiling fail closed', async () => {
  await expect(skillBundle({ ...meta, description: 'ok\n---\nextra: yes' }, 'Body', [])).rejects.toThrow();
  await expect(
    skillBundle(meta, 'Body', [{ relative_path: 'x', content: '💡'.repeat(65536) }]),
  ).rejects.toThrow();
});

test('UI and CLI validate Playbook actions locally and invoke through the gated HTTP route', async () => {
  const { createUiActionClient, syncActionRegistry } = await import('../src/index.ts');
  const { runCli } = await import('../src/cli/index.ts');
  const skill_id = id(),
    bundle = await skillBundle(meta, 'Example', []);
  const calls: string[] = [];
  const options = {
    baseUrl: 'https://fixture.invalid',
    token: 'fixture',
    fetch: async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      calls.push(String(url));
      expect(JSON.parse(String(init?.body))).toEqual({ skill_id, scope: 'global' });
      return Response.json(bundle);
    },
  };
  const client = createUiActionClient(options);
  expect(await client.invoke('read_skill', { skill_id })).toEqual(bundle);
  await expect(client.invoke('read_skill', { skill_id: 'invalid' })).rejects.toThrow();
  const output: string[] = [];
  expect(
    await runCli(['invoke', 'read_skill', '--input', JSON.stringify({ skill_id })], {
      ...options,
      stdout: (line) => output.push(line),
      stderr: () => {},
    }),
  ).toBe(0);
  expect(JSON.parse(output[0]!)).toEqual(bundle);
  expect(calls).toEqual(Array(2).fill(options.baseUrl + '/v2/actions/read_skill'));
  expect(syncActionRegistry.has('read_skill')).toBe(false);
});
