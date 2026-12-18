import { useMemo } from 'react';
import { component, type ComponentId } from '@activity-logger/core/workspace';

type Definition = {
  id: ComponentId;
  parentId?: ComponentId;
  actions: readonly string[];
  stateIds: readonly string[];
  resolveState: (el: HTMLElement) => string;
};
export type Target = Definition & { element: HTMLElement };
const mounts = new WeakMap<object, Target>();
const parents: Partial<Record<ComponentId, ComponentId>> = {
  'search.result': 'search.results',
  'search.results': 'palette.search',
  'palette.search': 'palette.trigger',
  'palette.actions': 'palette.trigger',
  'canvas.card': 'canvas',
  'canvas.close': 'canvas.card',
  'goal.node': 'goal.canvas',
  'goal.connector': 'goal.canvas',
  'memory.icon': 'source.details',
};
export function registerComponent(def: Definition) {
  const spec = component(def.id)!;
  if (
    def.actions.some((name) => !Object.hasOwn(spec.actions, name)) ||
    def.stateIds.some((state) => !spec.states.includes(state))
  )
    throw Error('Unknown component capability');
  return (element: HTMLElement | null) => {
    if (!element) return;
    const target = {
      ...def,
      element,
      resolveState: (el: HTMLElement) => {
        const value = def.resolveState(el);
        return def.stateIds.includes(value) ? value : '';
      },
    };
    element.dataset.componentId = def.id;
    mounts.set(element, target);
    return () => {
      if (mounts.get(element) === target) {
        mounts.delete(element);
        delete element.dataset.componentId;
      }
    };
  };
}
export function componentRef(id: ComponentId, state?: string | Definition['resolveState']) {
  const spec = component(id)!;
  return registerComponent({
    id,
    parentId: parents[id],
    actions: Object.keys(spec.actions),
    stateIds: spec.states,
    resolveState: typeof state === 'function' ? state : () => state ?? spec.states[0],
  });
}
export function useComponentRef(id: ComponentId, state?: string) {
  return useMemo(() => componentRef(id, state), [id, state]);
}
const excluded =
  '[hidden],[inert],.library-login,[data-private],.protected,input[type=password],textarea,audio,video,img,.key-debugger code,.key-debugger ol';
export function resolveTarget(path: readonly EventTarget[]) {
  for (const el of path) {
    if ('closest' in el && (el as Element).closest(excluded)) return;
    const target = mounts.get(el);
    if (target?.element.isConnected) return target;
  }
}
export function mounted(root: ParentNode) {
  return [...root.querySelectorAll<HTMLElement>('[data-component-id]')].flatMap(
    (el) => resolveTarget([el]) ?? [],
  );
}
export function parentOf(row: Target, root: ParentNode) {
  if (!row.parentId) return;
  const matches = mounted(root).filter((el) => el.id === row.parentId);
  return matches.find((el) => el.element.contains(row.element)) ?? matches[0];
}
export function childrenOf(row: Target, root: ParentNode) {
  const all = mounted(root);
  const parents = all.filter((t) => t.id === row.id);
  return all.filter(
    (el) =>
      el.parentId === row.id &&
      (parents.find((p) => p.element.contains(el.element)) ?? parents[0])?.element === row.element,
  );
}
