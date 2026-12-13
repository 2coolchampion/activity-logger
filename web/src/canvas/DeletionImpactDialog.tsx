import { useState, type ReactNode } from 'react';
import type { DeletionDecision, IncomingReference } from '@activity-logger/core/containers';
import type { CanvasJournal } from './canvas-journal';
import type { HybridStore } from './hybrid-store';

type Props = { store: HybridStore; id: string; open: (id: string) => void };
export type Impact = NonNullable<ReturnType<HybridStore['inspectContainerDeletion']>>;

export function BacklinksSection({ store, id, open }: Props) {
  const ids = store.backlinks(id);
  return <details className="backlinks">
    <summary>Backlinks</summary>
    {ids.map(key => <button key={key} onMouseDown={e => e.preventDefault()}
      onClick={() => open(key)}>{store.visible(key)?.title}</button>)}
    {!ids.length && <small>No backlinks</small>}
  </details>;
}

export function DeletionImpactDialog({ store, id, open, close, retired, commit, renderDeletionFooter }: Props & {
  commit: CanvasJournal['retire']; close: () => void; retired: () => void; renderDeletionFooter?: (impact: Impact) => ReactNode;
}) {
  const [impact, refresh] = useState(() => store.inspectContainerDeletion(id));
  const [choices, setChoices] = useState<Record<string, DeletionDecision>>({});
  const [stale, warn] = useState(false);
  const [saving, setSaving] = useState(false);
  if (!impact || store.masked || !store.visible(id)) return null;
  const items = impact.impactedItems;
  function all(choice: DeletionDecision) {
    setChoices(Object.fromEntries(items.map(item => [item.entityId, choice])));
  }
  function inspect(refs: IncomingReference[]) {
    return [...new Set(refs.map(ref => ref.consumer))].map(key =>
      <div key={key}>{store.visible(key)?.title} <button onClick={() => open(key)}>Inspect references</button></div>);
  }
  return <section className="impact" role="dialog" aria-label="Deletion Impact Check">
    <h2>Retire {store.visible(id)?.title}?</h2>
    <p>Local prose will disappear. Direct references will be invalidated.</p>
    {stale && <p role="alert" data-stale-impact="true">Content or references changed. Review the updated list and choose again.</p>}
    {inspect(impact.directConsumers)}
    {items.length > 0 && <div className="actions">
      <button onClick={() => all('keep_standalone')}>Keep all standalone</button>
      <button onClick={() => all('invalidate_everywhere')}>Invalidate all everywhere</button>
    </div>}
    {items.map(({ entityId, consumers }) => <fieldset key={entityId} data-impact-item={entityId}>
      <legend>{store.visible(entityId)?.body}</legend>
      {inspect(consumers)}
      {(['keep_standalone', 'invalidate_everywhere'] as const).map(choice =>
        <label key={choice}><input type="radio" name={entityId} checked={choices[entityId] === choice}
          onChange={() => setChoices({ ...choices, [entityId]: choice })} />
          {choice === 'keep_standalone' ? 'Keep standalone' : 'Invalidate everywhere'}</label>)}
    </fieldset>)}
    {renderDeletionFooter?.(impact)}
    <div className="actions">
      <button disabled={saving} onClick={close}>Cancel</button>
      <button disabled={saving || items.some(item => !choices[item.entityId])} onClick={async () => {
        setSaving(true);
        const result = await commit(id, impact.impactToken, choices);
        setSaving(false);
        if (result === 'retired') return retired();
        if (result === 'stale_impact') {
          setChoices({});
          refresh(store.inspectContainerDeletion(id));
          warn(true);
        }
      }}>Confirm retirement</button>
    </div>
  </section>;
}
