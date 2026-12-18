import { useState } from 'react';
import { lookupAction, type FeatureLesson } from '@activity-logger/core/workspace';
import type { Directory } from './seeds';
import { supported } from './sandbox';
import { componentRef } from './registry';

export type Learning = {
  directory: Directory;
  keysFor: (id: string) => string[];
  launch: (lesson: FeatureLesson, mode: FeatureLesson['defaultMode']) => void;
  liveReady: boolean;
};
export function LessonButtons({ lesson, learn }: { lesson: FeatureLesson; learn: Learning }) {
  const { launch, liveReady } = learn;
  if (lesson.kind === 'onboarding')
    return (
      <div className="actions">
        <button className="primary" disabled={!liveReady} onClick={() => launch(lesson, 'active')}>
          Start (Saves Changes)
        </button>
        {!liveReady && (
          <small>Requires online text and graph access. Choose Enable synced workspace in Actions.</small>
        )}
      </div>
    );
  if (!supported(lesson)) return <small>Unavailable · unsupported fixture or action sequence.</small>;
  const active = lesson.defaultMode === 'active';
  const bound = lesson.steps.every((s) => s.input !== 'key' || learn.keysFor(s.action).length);
  return (
    <div className="actions">
      {(active ? (['active', 'passive'] as const) : (['passive', 'active'] as const)).map((mode, i) => (
        <button
          key={mode}
          disabled={mode === 'active' && !bound}
          className={i === 0 ? 'primary' : ''}
          onClick={() => launch(lesson, mode)}
        >
          {mode === 'passive' ? 'Watch (Passive)' : 'Practice (Active)'}
        </button>
      ))}
      {!bound && <small>Assign the missing shortcut in Keyboard Shortcuts to practice.</small>}
    </div>
  );
}
export function Shortcuts({ actions, keysFor }: { actions: string[]; keysFor: Learning['keysFor'] }) {
  return (
    <div className="actions">
      {[...new Set(actions)].flatMap((action) =>
        keysFor(action).map((label) => (
          <small key={action + label}>
            {lookupAction(action)?.label} <kbd>{label}</kbd>
          </small>
        )),
      )}
    </div>
  );
}
export function FeatureList({ learn }: { learn: Learning }) {
  const [flows, group] = useState(false);
  const [filter, search] = useState('');
  const {
    directory: { documents, rows },
    keysFor,
  } = learn;
  const term = filter.trim().toLowerCase();
  const visible = rows.filter((row) =>
    term
      ? [
          row.title,
          row.summary,
          ...row.steps.flatMap((s) => keysFor(s.action)),
          ...row.components.flatMap((id) => [documents.get(id)?.title, documents.get(id)?.why]),
        ]
          .join(' ')
          .toLowerCase()
          .includes(term)
      : flows || row.kind === 'demo',
  );
  const flowGroups = ['Persistent onboarding', 'End-to-end flows', 'Single skills'];
  const groups = Map.groupBy(visible, (row) =>
    flows ? flowGroups[row.kind === 'onboarding' ? 0 : row.group === 'flow' ? 1 : 2] : row.components[0],
  );
  const ordered = [...groups];
  if (flows) ordered.sort(([a], [b]) => flowGroups.indexOf(a) - flowGroups.indexOf(b));
  const extras = [...documents.values()].filter(
    (doc) =>
      !flows &&
      !groups.has(doc.componentId) &&
      [doc.title, doc.why, ...doc.actions.flatMap(keysFor)].join(' ').toLowerCase().includes(term),
  );
  return (
    <section className="lesson-list" ref={componentRef('learn.list')}>
      <div className="lesson-filter">
        <div className="mode-switch" data-mode={flows ? 'Actions' : 'Search'}>
          <button aria-pressed={!flows} onClick={() => group(false)}>
            By component
          </button>
          <button aria-pressed={flows} onClick={() => group(true)}>
            By user flow
          </button>
        </div>
        <input
          type="search"
          data-initial=""
          aria-label="Find a lesson"
          placeholder="Search features or shortcuts"
          value={filter}
          onChange={(e) => search(e.target.value)}
        />
      </div>
      <p>
        {flows
          ? 'Follow a workflow from start to finish. Onboarding saves your work.'
          : 'Explore controls and practice safely with sample data.'}
      </p>
      {!visible.length && !extras.length && <p role="status">No matching features</p>}
      {ordered.map(([group, items]) => (
        <section key={group}>
          <h3>{documents.get(group)?.title ?? group}</h3>
          {documents.has(group) && <p>{documents.get(group)?.why}</p>}
          {items.map((row) => (
            <article key={row.slug} aria-label={row.title}>
              <small>
                <time>{row.released}</time> ·{' '}
                {row.kind === 'onboarding'
                  ? 'Live workspace'
                  : row.steps[0].input === 'key'
                    ? 'Guided keys + recall'
                    : 'Sample workspace'}
              </small>
              <h4>{row.title}</h4>
              <p>{row.summary}</p>
              <Shortcuts actions={row.steps.map((s) => s.action)} keysFor={keysFor} />
              <LessonButtons learn={learn} lesson={row} />
            </article>
          ))}
        </section>
      ))}
      {extras.map((doc) => (
        <details key={doc.componentId}>
          <summary>{doc.title}</summary>
          <p>{doc.why}</p>
          <Shortcuts actions={doc.actions} keysFor={keysFor} />
        </details>
      ))}
    </section>
  );
}
