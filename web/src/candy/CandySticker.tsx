import type { PointerEvent } from 'react';
import { preview, type CandyTrait } from './materials';
import './sticker.css';

export interface StickerProps {
  traits: readonly string[];
  candy?: CandyTrait;
  masked?: boolean;
  // Packaged assets only. Graph Traits cannot choose raster URLs.
  asset?: '/icons/favicon-48.png' | `data:image/png;base64,${string}`;
}

function move({ currentTarget: el, clientX, clientY }: PointerEvent<HTMLElement>) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = el.getBoundingClientRect();
  const axis = (n: number) => Math.max(-1, Math.min(1, 2 * n - 1));
  el.style.setProperty('--x', String(axis((clientX - box.left) / box.width)));
  el.style.setProperty('--y', String(axis((clientY - box.top) / box.height)));
  el.dataset.tracking = 'true';
}
function release({ currentTarget: el }: PointerEvent<HTMLElement>) {
  delete el.dataset.tracking;
  el.style.removeProperty('--x');
  el.style.removeProperty('--y');
}

export default function CandySticker({ traits, candy, masked, asset }: StickerProps) {
  const image = preview(traits, candy, masked);
  if (!image) return null;
  const src = asset && (asset === '/icons/favicon-48.png' || /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(asset))
    ? asset : image.src;
  return <i className="candy-sticker" aria-hidden="true" data-material={image.material}
    onPointerMove={move} onPointerDown={move} onPointerUp={release} onPointerLeave={release} onPointerCancel={release}>
    <i className="candy-face" style={{ maskImage: 'url("' + src + '")' }}>
      <img alt="" draggable={false} src={src} />
    </i>
  </i>;
}
