import { contextualLessons } from '@activity-logger/core/workspace';
import { LessonButtons, Shortcuts, type Learning } from './FeatureList';
import type { Target } from './registry';

export function ComponentCard({
  target,
  learn,
  back,
}: {
  target: Target;
  learn: Learning;
  back: () => void;
}) {
  const { directory, keysFor } = learn;
  const doc = directory.documents.get(target.id);
  const state = target.resolveState(target.element);
  const rows = contextualLessons(directory.rows, target.id);
  return (
    <aside role="dialog" aria-label="Component Card" className="component-card">
      <header>
        <h2>{doc?.title ?? target.id}</h2>
        <button onClick={back}>Back to inspection</button>
      </header>
      <p>{doc?.why}</p>
      <strong>Current state · {state}</strong>
      <dl>
        {doc?.states.map(({ id, meaning }) => (
          <div key={id}>
            <dt>{id}</dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
      <Shortcuts actions={[...target.actions]} keysFor={keysFor} />
      <h3>Contextual lessons · {rows.length}</h3>
      {!rows.length && <p>No lessons for this component yet.</p>}
      {rows.map((row) => (
        <article key={row.slug}>
          <strong>{row.title}</strong>
          <p>{row.summary}</p>
          <LessonButtons lesson={row} learn={learn} />
        </article>
      ))}
    </aside>
  );
}
