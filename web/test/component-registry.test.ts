import { expect, it } from 'vitest';
import { contextualLessons } from '@activity-logger/core/workspace';
import { lessons } from '../src/learn/seeds';
import { registerComponent, resolveTarget, parentOf, childrenOf } from '../src/learn/registry';

it('resolves deepest mounted instance, including portal parents, and forgets stale mounts', () => {
  const element = () =>
    ({
      dataset: {},
      isConnected: true,
      closest: () => null,
      contains: () => false,
    }) as unknown as HTMLElement;
  const parent = element(),
    child = element(),
    other = element();
  const mount = registerComponent({
    id: 'search.result',
    parentId: 'search.results',
    actions: ['result.peek'],
    stateIds: ['idle'],
    resolveState: () => 'idle',
  });
  const release = mount(child);
  mount(other);
  registerComponent({ id: 'search.results', actions: [], stateIds: ['ready'], resolveState: () => 'ready' })(
    parent,
  );
  const root = { querySelectorAll: () => [parent, child, other] } as unknown as HTMLElement;
  const row = resolveTarget([child, parent])!;
  expect(row.element).toBe(child);
  const group = parentOf(row, root)!;
  expect(group.element).toBe(parent);
  expect(childrenOf(group, root).map((r) => r.element)).toEqual([child, other]);
  release?.();
  expect(resolveTarget([child])).toBeUndefined();
  expect(childrenOf(group, root).map((r) => r.element)).toEqual([other]);
});
it('filters exact local steps, never flows, siblings or inherited recommendations', () => {
  const junk = { ...lessons[0], group: 'component' as const, components: ['search.result'], steps: [] };
  expect(contextualLessons([...lessons, junk], 'search.result').map((r) => r.slug)).toEqual([
    'open-two-notes-side-by-side',
    'preview',
  ]);
  expect(contextualLessons(lessons, 'canvas.card')[0].slug).toBe('open-two-notes-side-by-side');
  expect(contextualLessons(lessons, 'source.details')).toEqual([]);
});

it('excludes denied paths and clamps metadata to registered states', () => {
  const element = { dataset: {}, isConnected: true, closest: () => null } as unknown as HTMLElement;
  registerComponent({
    id: 'status.pill',
    actions: ['status.open'],
    stateIds: ['online'],
    resolveState: () => 'private text',
  })(element);
  expect(resolveTarget([element])!.resolveState(element)).toBe('');
  const denied = { closest: () => element } as unknown as HTMLElement;
  expect(resolveTarget([denied, element])).toBeUndefined();
});
