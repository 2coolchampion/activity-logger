import { useReducer, useState } from 'react';
import { readPrivacy } from '../canvas/privacy';
import type { ViewChoice } from '@activity-logger/core/views';
import { initialPreview, previewRows, runners, updatePreview, type PreviewState } from './view-preview-store';
import './views.css';

function Choice({ choice, label }: { choice: ViewChoice; label: string }) {
  return <div className="view-choice">
    <small>{label}</small>
    <strong>{choice.status === 'unresolved' ? 'Unresolved' : choice.name}</strong>
    <span>{choice.instructions}</span>
    {choice.detail && <em>{choice.detail}</em>}
  </div>;
}

export default function ViewPreviewPanel() {
  const [privacy] = useState(readPrivacy);
  const masked = privacy.streamer || privacy.narrow;
  const [state, dispatch] = useReducer(updatePreview, initialPreview());
  const streamer = masked || state.streamer;
  const rows = previewRows({ ...state, streamer });
  const count = rows.filter(row => row.after).length;
  return <section className="view-preview" aria-label="Runner preview">
    <header>
      <div><small>Development policy</small><h1>Runner preview</h1></div>
      <label><input type="checkbox" checked={streamer} disabled={masked}
        onChange={() => {
          window.getSelection()?.removeAllRanges();
          dispatch({ type: 'streamer' });
        }} /> Streamer Mode</label>
    </header>
    <p>Mark runners as out of quota to compare both Views. Changes stay in this preview.</p>
    <fieldset>
      <legend>Out of quota · priority order</legend>
      {runners.map((runner, i) => <label key={runner}>
        <input type="checkbox" checked={state.exhausted.includes(runner)}
          onChange={() => dispatch({ type: 'toggle', runner })} /> {i + 1}. {runner}
      </label>)}
    </fieldset>
    <div className="view-controls">
      <button onClick={() => dispatch({ type: 'apply' })}>Apply to preview</button>
      <button onClick={() => dispatch({ type: 'discard' })}>Discard</button>
      <label>Scope <select value={state.scope} onChange={e =>
        dispatch({ type: 'scope', scope: e.target.value as PreviewState['scope'] })}>
        <option value="global">Global</option>
        <option value="client:studio">Studio · local only</option>
      </select></label>
    </div>
    <p role="status">{count} of {rows.length} Views changed</p>
    <div className="view-grid">
      {rows.map(({ id, before, after }) => <article key={id} aria-label={id}>
        <h2>{id}</h2>
        <Choice choice={before} label="Current" />
        {after && <Choice choice={after} label="Preview" />}
      </article>)}
    </div>
  </section>;
}
