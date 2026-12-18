import { expect, test } from 'vitest';
import { validateJsonSchemaDefinition, validateAgainstJsonSchema } from '../src/schema-validator.ts';
import { createUiActionClient } from '../src/client.ts';
import {
  ConditionRecord,
  GoalRecord,
  KeymapConfig,
  VerifierSpec,
  assertSafeJsonInput,
  defaultKeymapConfig,
  defaultVerifierSpecs,
  popGoalFrame,
  projectGoal,
  pushGoalFrame,
  type GoalEdge,
  validateGoalEdge,
  verifyVerifierSpec,
  verifyWorkspaceRecord,
  workspaceSchemas,
  wouldCreateGoalCycle,
} from '../src/workspace/index.ts';

const goal = { v: 1, title: 'Travel', icon: 'project' };
const condition = { v: 1, title: 'If warm' };
test('v1 shipped definitions install and defaults validate against the Trait schemas', () => {
  expect(Object.keys(workspaceSchemas)).toHaveLength(6);
  for (const schema of Object.values(workspaceSchemas))
    expect(validateJsonSchemaDefinition(schema)).toEqual({ valid: true, errors: [] });
  for (const spec of Object.values(defaultVerifierSpecs)) {
    expect(VerifierSpec.safeParse(spec).success).toBe(true);
    expect(validateAgainstJsonSchema(workspaceSchemas['#verifier-spec'], spec).valid).toBe(true);
  }
  expect(KeymapConfig.safeParse(defaultKeymapConfig).success).toBe(true);
  expect(validateAgainstJsonSchema(workspaceSchemas['#keymap-config'], defaultKeymapConfig).valid).toBe(true);
  expect(defaultKeymapConfig.bindings.map((b) => b.action)).not.toContain('layer.dismiss');
  expect(GoalRecord.safeParse(goal).success).toBe(true);
  expect(ConditionRecord.safeParse(condition).success).toBe(true);
  expect(GoalRecord.safeParse({ ...goal, hidden: false }).success).toBe(false);
});

function nested(depth: number) {
  let value: unknown = null;
  while (depth-- > 0) value = [value];
  return value;
}
test('bounds JSON before parsing or stripping keys, even on malformed input', () => {
  const getter = Object.defineProperty({}, 'v', {
    get() {
      throw new Error('private');
    },
    enumerable: true,
  });
  for (const unsafe of [
    undefined,
    NaN,
    Infinity,
    () => 0,
    new Date(),
    getter,
    nested(17),
    Array(4096).fill(null),
    'é'.repeat(32768),
    Object.create({ hidden: 1 }),
    Array(3),
    { nested: [{ constructor: 'private' }] },
    JSON.parse('{"__proto__":0}'),
    { prototype: null },
  ]) {
    expect(() => assertSafeJsonInput(unsafe)).toThrow('Unsafe JSON input.');
    expect(verifyVerifierSpec(unsafe).diagnostics[0]?.code).toBe('UNSAFE_INPUT');
  }
  expect(() => assertSafeJsonInput(nested(16))).not.toThrow();
  expect(() => assertSafeJsonInput(Array(4095).fill(1))).not.toThrow();
  expect(() => assertSafeJsonInput('é'.repeat(32767))).not.toThrow();
});

const spec = defaultVerifierSpecs['#goal'];
test('verifiers are closed, bounded, target-specific and cannot disable mandatory rules', () => {
  for (const seed of Object.values(defaultVerifierSpecs)) {
    expect(verifyVerifierSpec(seed)).toEqual({ valid: true, diagnostics: [] });
    expect(verifyWorkspaceRecord('#verifier-spec', seed).valid).toBe(true);
  }
  let deep: unknown = {};
  for (let i = 0; i < 9; i++) deep = { items: deep };
  for (const schema of [
    { $ref: '#' },
    { properties: { title: { pattern: 'x' } } },
    { items: { eval: 'x' } },
    { additionalProperties: true },
    { required: ['x.y'] },
    { properties: { 'a[2]': {} } },
    { minLength: -1 },
    deep,
    { properties: Object.fromEntries(Array.from({ length: 256 }, (_, i) => ['k' + i, {}])) },
    { const: 'é'.repeat(8192) },
  ]) {
    expect(verifyVerifierSpec({ ...spec, schema }).valid).toBe(false);
  }
  for (const patch of [
    { target: '#verifier-spec' },
    { rules: [] },
    { rules: ['validWhen'] },
    { contract: 2 },
    { rules: ['validGoal', 'validGoal'] },
    { rules: ['eval'] },
    { code: 'private' },
  ]) {
    expect(verifyVerifierSpec({ ...spec, ...patch }).valid).toBe(false);
  }
  expect(verifyWorkspaceRecord('#goal', goal, defaultVerifierSpecs['#condition']).valid).toBe(false);
  expect(
    verifyWorkspaceRecord('#goal', goal, { ...spec, schema: { properties: { title: { maxLength: 3 } } } })
      .valid,
  ).toBe(false);
  expect(verifyWorkspaceRecord('#goal', { ...goal, title: ' ' }, { ...spec, schema: {} }).valid).toBe(false);
  expect(
    verifyWorkspaceRecord('#goal', goal, { ...spec, schema: { required: ['private'] } }).diagnostics[0]?.path,
  ).toBe('$');
});
test('goal and condition records use trimmed titles, finite bounds and closed shapes', () => {
  expect(verifyWorkspaceRecord('#goal', goal).valid).toBe(true);
  expect(verifyWorkspaceRecord('#condition', condition).valid).toBe(true);
  for (const patch of [
    { title: ' a' },
    { extra: true },
    { title: '' },
    { title: 'a'.repeat(121) },
    { icon: 'file' },
    { v: 2 },
  ]) {
    expect(verifyWorkspaceRecord('#goal', { ...goal, ...patch }).valid).toBe(false);
  }
  for (const title of ['  ', 'a'.repeat(241), null])
    expect(verifyWorkspaceRecord('#condition', { v: 1, title }).valid).toBe(false);
});

const row = { id: 'test', action: 'keys.help', keys: ['g'], when: '' };
const keymap = (...bindings: unknown[]) =>
  verifyWorkspaceRecord('#keymap-config', { v: 1, profile: 'default', bindings });
test('bindings cannot capture reserved shortcuts or expand the action catalog', () => {
  expect(verifyWorkspaceRecord('#keymap-config', defaultKeymapConfig)).toEqual({
    valid: true,
    diagnostics: [],
  });
  expect(keymap().valid).toBe(true);
  for (const patch of [
    { keys: [] },
    { keys: ['Ctrl'] },
    { keys: ['Escape'] },
    { keys: ['Mod+N'] },
    { keys: ['k', 'Ctrl+T'] },
    { keys: ['a', 'b', 'c'] },
    { keys: ['bad'] },
    { action: 'unknown' },
    { action: 'layer.dismiss' },
    { id: 'bad id' },
    { when: 'canvas && !canvas' },
    { when: 'goalGraphOpen && canvas' },
    { when: "paletteMode == 'search'" },
    { when: 'online()' },
    { extra: true },
  ]) {
    expect(keymap({ ...row, ...patch }).valid, JSON.stringify(patch)).toBe(false);
  }
  expect(keymap(row, { ...row, keys: ['j'] }).diagnostics[0]?.path).toBe('bindings[1].id');
  expect(keymap({ ...row, when: 'unknown' }).diagnostics[0]?.code).toBe('UNKNOWN_CONTEXT');
  expect(keymap(...Array(129).fill(row)).valid).toBe(false);
});
test('overlap includes either prefix order and both expansions after guard intersection', () => {
  for (const [a, b] of [
    [['g'], ['G', 'k']],
    [['g', 'k'], ['g']],
    [['?'], ['Shift+/']],
    [['Mod+K'], ['Ctrl+k']],
    [['Mod+K'], ['Meta+K', 'j']],
    [
      ['g', 'Meta+K'],
      ['G', 'Mod+K'],
    ],
  ]) {
    expect(keymap({ ...row, keys: a }, { ...row, id: 'other', keys: b }).diagnostics).toMatchObject([
      { path: 'bindings[1].keys', code: 'OVERLAP', relatedPath: 'bindings[0].keys' },
    ]);
  }
  expect(keymap({ ...row, when: 'online' }, { ...row, id: 'other', when: '!online' }).valid).toBe(true);
  expect(keymap(row, { ...row, id: 'other', action: 'result.peek' }).valid).toBe(true);
  expect(keymap({ ...row, keys: ['g', 'j'] }, { ...row, id: 'other', keys: ['g', 'k'] }).valid).toBe(true);
});
test('diagnostics are bounded, sorted, deterministic and redact supplied data', () => {
  const rows = Array.from({ length: 128 }, (_, i) => ({
    ...row,
    id: 'id' + i,
    action: 'private',
    when: 'private',
  }));
  const first = keymap(...rows);
  expect(first).toEqual(keymap(...rows));
  expect(first.diagnostics).toHaveLength(32);
  const paths = first.diagnostics.map((d) => d.path + ' ' + d.code);
  expect(paths).toEqual([...paths].sort());
  expect(JSON.stringify(first)).not.toContain('private');
});

const doc = {
  v: 1,
  componentId: 'status.pill',
  title: 'Status',
  why: 'See connection status.',
  states: [{ id: 'online', meaning: 'Connected' }],
  actions: ['status.open'],
};
const step = {
  target: 'search.result',
  action: 'result.peek',
  input: 'key',
  prompt: 'Peek at the result.',
  expect: 'peek.opened',
};
const lesson = {
  v: 1,
  slug: 'peek',
  title: 'Peek',
  summary: 'Preview a result.',
  released: '2026-10-02',
  group: 'component',
  components: ['search.result'],
  flow: 'search',
  order: 1,
  kind: 'demo',
  defaultMode: 'active',
  fixture: 'search',
  steps: [step],
};
test('component docs describe registered states and actions of this exact component', () => {
  expect(verifyWorkspaceRecord('#component-doc', doc).valid).toBe(true);
  for (const patch of [
    { componentId: 'status' },
    { actions: ['unknown'] },
    { actions: ['result.peek'] },
    { states: [{ id: 'evil', meaning: 'Connected' }] },
    { states: [...doc.states, ...doc.states] },
    { title: '<script>' },
    { why: 'https://example.com' },
    { url: 'private' },
  ]) {
    expect(verifyWorkspaceRecord('#component-doc', { ...doc, ...patch }).valid).toBe(false);
  }
});
test('lesson steps require a registered target, action, input, postcondition and compatible fixture', () => {
  const check = (patch: object) => verifyWorkspaceRecord('#feature-lesson', { ...lesson, ...patch }).valid;
  expect(check({})).toBe(true);
  expect(check({ kind: 'onboarding', fixture: 'live', flow: 'new-user-onboarding' })).toBe(true);
  for (const patch of [
    { fixture: 'live' },
    { kind: 'onboarding', fixture: 'live', flow: 'unknown' },
    { kind: 'onboarding', fixture: 'live', flow: 'owner-onboarding', defaultMode: 'passive' },
    { steps: [] },
    { steps: Array(41).fill(step) },
    { order: 1000 },
    { released: '2026-02-30' },
    { components: ['search.results'] },
    { components: ['unknown'] },
    { fixture: 'empty' },
    { components: ['search.result', 'status.pill'] },
    { summary: '<i>html</i>' },
  ]) {
    expect(check(patch), JSON.stringify(patch)).toBe(false);
  }
  for (const patch of [
    { action: 'unknown' },
    { target: 'private' },
    { action: 'goal.open' },
    { expect: 'goal.saved' },
    { input: 'form' },
    { fill: 'sampleQuery' },
    { selector: 'input' },
    { prompt: 'javascript:alert(1)' },
    { keys: ['k'] },
  ]) {
    expect(check({ steps: [{ ...step, ...patch }] })).toBe(false);
  }
});

const [g, a, b, c] = [1, 2, 3, 4].map((n) => '00000000-0000-4000-8000-00000000000' + n) as [
  string,
  string,
  string,
  string,
];
const member = (source_id: string, target_id: string): GoalEdge => ({
  source_id,
  target_id,
  relation_type: 'goal_member',
  scope: 'entity:' + source_id,
  sort_order: 0,
  props: { v: 1, x: -100000, y: 0 },
});
const link: GoalEdge = {
  source_id: a,
  target_id: b,
  relation_type: 'goal_link',
  scope: 'entity:' + g,
  sort_order: 1,
  props: { v: 1, label: 'Pack', condition: 'If warm' },
};
test('memberships reject cycles, wrong scope and bad coordinates, links allow directed loops only between members', () => {
  const edges = [member(g, a), member(g, b), member(b, c)];
  expect(validateGoalEdge(g, member(g, a)).valid).toBe(true);
  expect(validateGoalEdge(g, link, edges).valid).toBe(true);
  expect(validateGoalEdge(g, { ...link, source_id: b, target_id: a }, [...edges, link]).valid).toBe(true);
  expect(wouldCreateGoalCycle(c, g, edges)).toBe(true);
  expect(validateGoalEdge(c, member(c, g), edges).valid).toBe(false);
  expect(validateGoalEdge(g, link, [member(g, a), member(c, b)]).valid).toBe(false);
  for (const edge of [
    member(g, g),
    member(a, b),
    { ...link, target_id: a },
    { ...link, sort_order: 2 ** 31 },
    { ...link, scope: 'global' },
    { ...link, props: { ...link.props, condition: '' } },
    { ...member(g, a), props: { v: 1, x: 100001, y: 5 } },
    { ...member(g, a), props: { v: 1, x: 1, y: NaN } },
  ]) {
    expect(validateGoalEdge(g, edge, edges).valid).toBe(false);
  }
});
test('projection deduplicates, filters other scopes and prunes hidden members and dangling links', () => {
  const rows = [link, member(g, b), member(g, a), member(g, a), member(c, a), { ...link, target_id: c }];
  const full = projectGoal(g, rows, new Set([g, a, b, c]));
  expect(full.members.map((m) => m.target_id)).toEqual([a, b]);
  expect(full.links).toEqual([link]);
  expect(projectGoal(g, rows, new Set([g, b])).links).toEqual([]);
  expect(projectGoal(g, rows, new Set([a, b])).members).toEqual([]);
});
test('breadcrumbs restore an existing frame, back up and stop at sixteen', () => {
  const root = { goalId: g, panX: 100, panY: 0, zoom: 2, selectedId: null, focusOrigin: null };
  const stack = pushGoalFrame([root], { ...root, goalId: b });
  expect(pushGoalFrame(stack, { ...root, panX: 0 })).toEqual([root]);
  expect(popGoalFrame(stack)).toEqual([root]);
  expect(popGoalFrame(stack, g)).toEqual([root]);
  expect(popGoalFrame([])).toEqual([]);
  const full = Array.from({ length: 16 }, (_, i) => ({ ...root, goalId: String(i) }));
  expect(pushGoalFrame(full, root)).toEqual(full);
});

test('sync discovery uses the same authenticated GET contract independently of regular discovery', async () => {
  const calls: string[] = [];
  const client = createUiActionClient({
    baseUrl: 'https://example.org/',
    token: 'token',
    fetch: async (url, init) => {
      calls.push(String(url));
      expect(init?.method).toBe('GET');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token');
      expect(init?.credentials).toBe('include');
      return Response.json({ actions: [{ name: 'trait_put', version: 1 }] });
    },
  });
  await client.discover();
  expect(await client.discoverSync()).toEqual({ actions: [{ name: 'trait_put', version: 1 }] });
  expect(calls).toEqual(['https://example.org/v2/actions', 'https://example.org/v2/actions?sync=1']);
});

test('the verifier excludes impossible editor interception in both strokes', () => {
  expect(keymap({ ...row, action: 'palette.search', when: 'editorFocused' }).valid).toBe(false);
  expect(
    keymap({ ...row, action: 'palette.search', keys: ['Mod+K', 'g'], when: 'editorFocused' }).valid,
  ).toBe(false);
  expect(keymap({ ...row, action: 'palette.search', keys: ['Mod+K'], when: 'editorFocused' }).valid).toBe(
    true,
  );
});
test('plain conditions allow comparison operators, and injected lesson steps fail closed', () => {
  expect(verifyWorkspaceRecord('#condition', { ...condition, title: 'Temperature > 25°C' }).valid).toBe(true);
  const form = {
    target: 'palette.search',
    action: 'query.fill',
    input: 'form',
    fill: 'sampleQuery',
    prompt: 'Type a query.',
    expect: 'query.changed',
  };
  const sample = { ...lesson, components: ['palette.search'], steps: [form] };
  expect(verifyWorkspaceRecord('#feature-lesson', sample).valid).toBe(true);
  expect(
    verifyWorkspaceRecord('#feature-lesson', { ...sample, steps: [{ ...form, fill: 'sampleGoal' }] }).valid,
  ).toBe(false);
});

test('a newer edge revision replaces a repeated page row before visibility pruning', () => {
  const previous = { ...member(g, a), edge_id: c, revision: 1 };
  const latest = { ...member(g, b), edge_id: c, revision: 2 };
  expect(projectGoal(g, [latest, previous], new Set([g, a, b])).members).toEqual([latest]);
  expect(projectGoal(g, [previous, latest], new Set([g, a])).members).toEqual([]);
});
