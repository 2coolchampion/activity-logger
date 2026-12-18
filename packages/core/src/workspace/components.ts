import type { ActionId } from './catalog.ts';
import type { FeatureLesson, LessonStep } from './contracts.ts';

// This registry is a ceiling on what synced data may describe. Hosts still
// need a mounted target, the capability and trusted confirmation for writes.
export const onboardingFlows = ['owner-onboarding', 'new-user-onboarding'] as const;
interface Capability {
  expect: string;
  fill?: LessonStep['fill'];
}
interface Component {
  states: readonly string[];
  actions: Partial<Record<ActionId, Capability>>;
  fixtures?: readonly FeatureLesson['fixture'][];
}
const searchActions = {
  'result.peek': { expect: 'peek.opened' },
  'result.open': { expect: 'result.opened' },
  'result.alongside': { expect: 'result.alongside' },
  'result.prev': { expect: 'result.selected' },
  'result.next': { expect: 'result.selected' },
} as const;
export const componentCatalog = {
  'palette.trigger': {
    states: ['ready', 'filtered'],
    actions: {
      'palette.search': { expect: 'palette.opened' },
      'palette.actions': { expect: 'palette.opened' },
    },
  },
  'quick.create': {
    states: ['open', 'draft'],
    actions: {
      'create.open': { expect: 'create.opened' },
      'create.fill': { expect: 'create.changed', fill: 'sampleText' },
      'note.save': { expect: 'note.saved' },
    },
  },
  'memory.icon': {
    states: ['locked', 'unlocked'],
    actions: { 'icon.edit': { expect: 'icon.changed' } },
  },
  'source.details': { states: ['ready'], actions: {} },
  'learn.list': {
    states: ['open'],
    actions: { 'lessons.open': { expect: 'lessons.opened' }, 'lesson.watch': { expect: 'demo.finished' } },
  },
  'learn.inspector': { states: ['active'], actions: { 'inspector.open': { expect: 'inspector.opened' } } },
  'palette.search': {
    states: ['open', 'closed', 'empty', 'results'],
    actions: {
      'palette.search': { expect: 'palette.opened' },
      'query.fill': { expect: 'query.changed', fill: 'sampleQuery' },
      'layer.dismiss': { expect: 'palette.closed' },
    },
  },
  'palette.actions': {
    states: ['open', 'closed'],
    actions: {
      'theme.choose': { expect: 'theme.changed' },
      'palette.actions': { expect: 'palette.opened' },
      'layer.dismiss': { expect: 'palette.closed' },
    },
  },
  'search.results': { states: ['empty', 'selected', 'ready'], actions: searchActions, fixtures: ['search'] },
  'search.result': { states: ['selected', 'active', 'idle'], actions: searchActions, fixtures: ['search'] },
  canvas: {
    states: ['empty', 'focused', 'search'],
    actions: {
      'palette.search': { expect: 'palette.opened' },
      'palette.actions': { expect: 'palette.opened' },
      'create.open': { expect: 'create.opened' },
      'layer.dismiss': { expect: 'query.cleared' },
    },
  },
  'canvas.card': {
    states: ['active', 'focused', 'idle'],
    actions: { 'card.activate': { expect: 'card.active' }, 'card.close': { expect: 'card.closed' } },
    fixtures: ['canvas', 'search'],
  },
  'canvas.close': {
    states: ['visible', 'hidden'],
    actions: { 'card.close': { expect: 'card.closed' } },
    fixtures: ['canvas', 'search'],
  },
  'peek.panel': {
    states: ['open', 'closed'],
    actions: { 'layer.dismiss': { expect: 'peek.closed' } },
    fixtures: ['canvas', 'search', 'workflow'],
  },
  'status.pill': {
    states: ['online', 'offline', 'checking', 'masked'],
    actions: { 'status.inspect': { expect: 'status.inspected' }, 'status.open': { expect: 'status.opened' } },
  },
  'keys.help': {
    states: ['open', 'closed', 'prefix'],
    actions: { 'keys.help': { expect: 'keys.opened' }, 'layer.dismiss': { expect: 'keys.closed' } },
  },
  'keys.editor': {
    states: ['recording', 'conflict', 'ready'],
    actions: { 'keys.edit': { expect: 'keys.editor.opened' } },
  },
  'keys.debugger': {
    states: ['open', 'closed'],
    actions: { 'keys.debug': { expect: 'keys.debugger.opened' } },
  },
  'create.dialog': {
    states: ['open', 'closed', 'draft'],
    actions: {
      'create.open': { expect: 'create.opened' },
      'create.fill': { expect: 'create.changed', fill: 'sampleText' },
    },
  },
  'goal.canvas': {
    states: ['empty', 'selected'],
    actions: {
      'goal.attach': { expect: 'member.added' },
      'condition.add': { expect: 'condition.added' },
      'goal.back': { expect: 'goal.closed' },
      'goal.create': { expect: 'goal.create.opened' },
    },
    fixtures: ['workflow'],
  },
  'goal.node': {
    states: ['selected', 'idle'],
    actions: { 'goal.open': { expect: 'goal.opened' } },
    fixtures: ['workflow'],
  },
  'goal.connector': {
    states: ['selected', 'idle'],
    actions: { 'connector.save': { expect: 'connector.saved' } },
    fixtures: ['workflow'],
  },
  'goal.dialog': {
    states: ['open', 'closed'],
    actions: {
      'goal.save': { expect: 'goal.saved' },
      'goal.fill': { expect: 'goal.changed', fill: 'sampleGoal' },
      'goal.create': { expect: 'goal.create.opened' },
    },
  },
  inspector: {
    states: ['active', 'inactive'],
    actions: { 'inspector.open': { expect: 'inspector.opened' } },
  },
  'lessons.list': { states: ['open', 'closed'], actions: { 'lessons.open': { expect: 'lessons.opened' } } },
} as const satisfies Record<string, Component>;

type Expected<T> = T extends { expect: infer E } ? E : never;
type Catalog = typeof componentCatalog;
export type LessonExpectation = {
  [K in keyof Catalog]: Expected<Catalog[K]['actions'][keyof Catalog[K]['actions']]>;
}[keyof Catalog];

export type ComponentId = keyof typeof componentCatalog;
export function component(id: string): Component | undefined {
  return Object.hasOwn(componentCatalog, id) ? componentCatalog[id as ComponentId] : undefined;
}
export function capability(id: string, action: ActionId) {
  return component(id)?.actions[action];
}
export function safeStep(step: LessonStep, action: ActionId) {
  const spec = capability(step.target, action);
  if (!spec || step.expect !== spec.expect) return false;
  if (spec.fill) return step.input === 'form' && (step.fill === undefined || step.fill === spec.fill);
  return step.input !== 'form' && step.fill === undefined;
}
