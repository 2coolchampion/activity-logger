import { useEffect, useState } from 'react';
import type { Summary } from './goalNavigation';
import type { Library } from '../library/LibraryGate';

export function GraphPeek({ row, library }: { row: Summary; library: Library }) {
  const [result, setResult] = useState<{ library: Library; text: string }>();
  const text = row.kind === 'text' || row.kind === 'code';
  useEffect(() => {
    if (!text || !library.online || !library.workspace || !library.actions.includes('text_read')) return;
    let active = true;
    const api = library.workspaceClient(library.workspace.partition);
    void api.invoke('text_read', { entity_id: row.entityId, streamer_mode: true })
      .then(value => { if (active) setResult({ library, text: value.plain_text }); },
        () => { if (active) setResult({ library, text: 'Text unavailable.' }); });
    return () => { active = false; };
  }, [library, row.entityId, text]);
  return <p className="protected">{text
    ? result?.library === library ? result.text : 'Text unavailable.'
    : row.kind === 'goal' ? 'Goal' : row.kind === 'condition' ? 'Condition' : 'Entity'}</p>;
}
