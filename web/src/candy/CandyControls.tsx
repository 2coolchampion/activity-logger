import { memo, useEffect, useState } from 'react';
import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';
import { RegisteredSticker } from '../mini-apps/registry';
import { materials, preview, type CandyTrait, type Material } from './materials';
import { validateSvg } from './svg';

const key = (id: string) => 'client:web-canvas:candy:' + id;
function read(id: string): CandyTrait {
  try {
    const value = JSON.parse(localStorage.getItem(key(id)) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

type CandyEdit = { material: Material | undefined } | { svg: string | undefined };

export function saveCandy(id: string, edit: CandyEdit) {
  const next = { ...read(id), ...edit };
  localStorage.setItem(key(id), JSON.stringify(next));
  return next;
}

type Props = { item: AuthorizedCanvasItem; masked: boolean };

export const TileSticker = memo(function TileSticker({ item, masked }: Props) {
  return <RegisteredSticker traits={item.traits} masked={masked} candy={masked ? {} : read(item.entityId)} />;
});

export const CandyControls = memo(function CandyControls({ item, masked }: Props) {
  if (masked) return <TileSticker item={item} masked />;
  return <Picker key={item.entityId} item={item} />;
});

function Picker({ item: { entityId, traits } }: Pick<Props, 'item'>) {
  const [candy, setCandy] = useState(() => read(entityId));
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === null || event.key === key(entityId)) setCandy(read(entityId));
    }
    window.addEventListener('storage', sync);
    setCandy(read(entityId));
    return () => window.removeEventListener('storage', sync);
  }, [entityId]);
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const active = preview(traits, candy)!;
  const validated = source ? validateSvg(source) : undefined;
  function save(edit: CandyEdit) {
    try {
      setCandy(saveCandy(entityId, edit));
      setError('');
    } catch { setError('Unable to save this sticker in the browser.'); }
  }
  return <details className="candy-picker">
    <summary><RegisteredSticker traits={traits} candy={candy} /> Customize Candy</summary>
    <div role="group" aria-label="Candy material">
      {(Object.keys(materials) as Material[]).map(material =>
        <button key={material} aria-pressed={active.material === material}
          onClick={() => save({ material })}>
          <RegisteredSticker traits={traits} candy={{ ...candy, material }} />
          {materials[material]}
        </button>)}
    </div>
    <textarea aria-label="Sticker SVG" rows={2} value={source} placeholder="Static SVG · up to 8192 bytes"
      onChange={event => setSource(event.target.value)} />
    {validated && 'error' in validated ? <small role="alert">{validated.error}</small>
      : active.error && <small role="alert">{active.error} Showing the catalog icon.</small>}
    <div className="actions">
      <button disabled={!validated || 'error' in validated} onClick={() => {
        save({ svg: source });
        setSource('');
      }}>Apply SVG</button>
      <button onClick={() => { setSource(''); save({ svg: undefined }); }}>Use catalog icon</button>
      <button onClick={() => save({ material: undefined })}>Use Trait finish</button>
    </div>
    {error && <small role="alert">{error}</small>}
  </details>;
}
