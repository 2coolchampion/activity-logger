import { z } from 'zod';
import { actionCatalog } from './catalog.ts';

export const WorkspaceKind = z.enum([
  '#keymap-config',
  '#goal',
  '#condition',
  '#component-doc',
  '#feature-lesson',
]);
export type WorkspaceKind = z.infer<typeof WorkspaceKind>;
export type WorkspaceTrait = WorkspaceKind | '#verifier-spec';
export const VerifierRule = z.enum([
  'knownAction',
  'validChord',
  'validWhen',
  'noOverlap',
  'knownComponent',
  'knownFixture',
  'safeSteps',
  'validGoal',
]);
export type VerifierRule = z.infer<typeof VerifierRule>;
const version = z.literal(1);
const jsonObject = z.record(z.string(), z.json());
export type JsonObject = z.infer<typeof jsonObject>;
export const VerifierSpec = z.strictObject({
  v: version,
  target: WorkspaceKind,
  contract: version,
  schema: jsonObject,
  rules: z.array(VerifierRule).max(8),
});
export type VerifierSpec = z.infer<typeof VerifierSpec>;

const slug = z
  .string()
  .min(1)
  .max(64)
  .refine((s) => /^[a-z][a-z0-9.-]{0,63}$/.test(s));
export const KeyBinding = z.strictObject({
  id: slug,
  action: slug,
  keys: z.array(z.string().min(1).max(48)).min(1).max(2),
  when: z.string().max(256),
});
export type KeyBinding = z.infer<typeof KeyBinding>;
export const KeymapConfig = z.strictObject({
  v: version,
  profile: z.literal('default'),
  bindings: z.array(KeyBinding).max(128),
});
export type KeymapConfig = z.infer<typeof KeymapConfig>;

const plain = (n: number) =>
  z
    .string()
    .min(1)
    .max(n)
    .refine((s) => s.length <= n && s.trim() === s && !/(?:\u0000|<[\/!a-z][^>]*>)/i.test(s));
export const GoalRecord = z.strictObject({
  v: version,
  title: plain(120),
  icon: z.enum(['project', 'reference', 'journal', 'tool']),
});
export type GoalRecord = z.infer<typeof GoalRecord>;
export const ConditionRecord = z.strictObject({ v: version, title: plain(240) });
export type ConditionRecord = z.infer<typeof ConditionRecord>;
const position = z.number().min(-100000).max(100000);
export const GoalMemberProps = z.strictObject({ v: version, x: position, y: position });
export type GoalMemberProps = z.infer<typeof GoalMemberProps>;
export const GoalLinkProps = z.strictObject({
  v: version,
  label: plain(100),
  condition: plain(240).nullable(),
});
export type GoalLinkProps = z.infer<typeof GoalLinkProps>;

const prose = (n: number) =>
  plain(n).refine((s) => !/(?:[<>]|:\/\/|\bwww\.|\b(?:javascript|data|mailto):)/i.test(s));
const releaseDate = z.iso.date();
const title = prose(100);
const description = prose(400);
export const ComponentDoc = z.strictObject({
  v: version,
  componentId: slug,
  title,
  why: description,
  states: z.array(z.strictObject({ id: slug, meaning: description })).max(16),
  actions: z.array(slug).max(16),
});
export type ComponentDoc = z.infer<typeof ComponentDoc>;
export const LessonStep = z.strictObject({
  target: slug,
  action: slug,
  input: z.enum(['pointer', 'key', 'form']),
  prompt: description,
  expect: slug,
  fill: z.enum(['sampleText', 'sampleQuery', 'sampleGoal']).optional(),
});
export type LessonStep = z.infer<typeof LessonStep>;
export const FeatureLesson = z.strictObject({
  v: version,
  slug,
  title,
  summary: description,
  released: z
    .string()
    .min(10)
    .max(10)
    .refine((s) => releaseDate.safeParse(s).success),
  group: z.enum(['component', 'flow']),
  components: z.array(slug).min(1).max(16),
  flow: slug,
  order: z.int().min(0).max(999),
  kind: z.enum(['demo', 'onboarding']),
  defaultMode: z.enum(['passive', 'active']),
  fixture: z.enum(['canvas', 'search', 'workflow', 'empty', 'live']),
  steps: z.array(LessonStep).min(1).max(40),
});
export type FeatureLesson = z.infer<typeof FeatureLesson>;

export const workspaceDtos = {
  '#verifier-spec': VerifierSpec,
  '#goal': GoalRecord,
  '#condition': ConditionRecord,
  '#keymap-config': KeymapConfig,
  '#component-doc': ComponentDoc,
  '#feature-lesson': FeatureLesson,
} as const;

// Keep schema documents in the editable keyword subset. Zod refinements and
// named rules are always enforced separately, even if a verifier uses {}.
function document(dto: z.ZodType): JsonObject {
  const { $schema, ...definition } = z.toJSONSchema(dto);
  return jsonObject.parse(definition);
}
export const workspaceSchemas = {
  // Avoid recursive JSON references. The verifier checks the schema contents.
  '#verifier-spec': document(VerifierSpec.extend({ schema: z.looseObject({}) })),
  '#keymap-config': document(KeymapConfig),
  '#goal': document(GoalRecord),
  '#condition': document(ConditionRecord),
  '#component-doc': document(ComponentDoc),
  '#feature-lesson': document(FeatureLesson),
} satisfies Record<WorkspaceTrait, JsonObject>;
export const goalSchema = workspaceSchemas['#goal'];
export const conditionSchema = workspaceSchemas['#condition'];

function spec(target: WorkspaceKind, ...rules: VerifierRule[]): VerifierSpec {
  return { v: 1, target, contract: 1, schema: workspaceSchemas[target], rules };
}
export const defaultVerifierSpecs = {
  '#keymap-config': spec('#keymap-config', 'knownAction', 'validChord', 'validWhen', 'noOverlap'),
  '#goal': spec('#goal', 'validGoal'),
  '#condition': spec('#condition', 'validGoal'),
  '#component-doc': spec('#component-doc', 'knownComponent', 'knownAction'),
  '#feature-lesson': spec('#feature-lesson', 'knownComponent', 'knownAction', 'knownFixture', 'safeSteps'),
} satisfies Record<WorkspaceKind, VerifierSpec>;

export const defaultKeymapConfig: KeymapConfig = {
  v: 1,
  profile: 'default',
  bindings: actionCatalog
    .filter((a) => !a.reserved && a.defaultKeys.length)
    .map((a) => ({
      id: a.id,
      action: a.id,
      keys: [...a.defaultKeys],
      when: '',
    })),
};
export type WorkspaceRecord = z.infer<(typeof workspaceDtos)[WorkspaceKind]>;
