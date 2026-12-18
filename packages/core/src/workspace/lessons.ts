import type { FeatureLesson } from './contracts.ts';

// Context cards only launch self-contained practice. Cross-component flows
// need their full setup and are listed in the directory instead.
export function contextualLessons(rows: readonly FeatureLesson[], id: string) {
  return rows.filter(
    (row) =>
      row.kind === 'demo' &&
      row.group === 'component' &&
      row.components.includes(id) &&
      row.steps.some((step) => step.target === id),
  );
}

export function lessonOrder(a: FeatureLesson, b: FeatureLesson) {
  return b.released.localeCompare(a.released) || a.order - b.order || a.slug.localeCompare(b.slug);
}
