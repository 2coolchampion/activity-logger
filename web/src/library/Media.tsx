import { useEffect, useState } from 'react';
import type { MediaVariant, LibraryItem } from '@activity-logger/core';
import type { Library } from './LibraryGate';
import { libraryClient } from './client';

async function privateBlob(entity_id: string, variant: MediaVariant, signal: AbortSignal, refresh: () => void) {
  const { url, mime } = await libraryClient(signal, refresh).invoke('media_read', { entity_id, variant });
  const path = '/v2/media/' + entity_id + '/' + variant;
  if (url !== path && url !== path + '?streamer_mode=1') throw Error('Invalid media path');
  const response = await fetch(url, { signal, credentials: 'same-origin', redirect: 'error',
    cache: 'no-store', referrerPolicy: 'no-referrer' });
  if ([401, 403, 404].includes(response.status)) refresh();
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== mime)
    throw Error('Unavailable');
  if ((variant === 'webp' || variant === 'avif') && mime !== 'image/' + variant) throw Error('Invalid variant');
  if (mime === 'image/jxl') {
    if (variant !== 'original') throw Error('Invalid JPEG XL variant');
  } else if (mime === 'image/svg+xml') {
    if (variant !== 'candy' || !response.headers.get('Content-Security-Policy')?.includes('sandbox'))
      throw Error('Unsafe image');
  } else if (!/^(image\/(webp|avif|png|jpeg)|audio\/(mp4|x-m4a))$/.test(mime)) throw Error('Unsupported media');
  return response.blob();
}

// Probe the actual original. Browser MIME support alone doesn't guarantee
// decoding. Each fallback gets its own authorized, same-origin media read.
export async function previewUrl(entity: string, variant: MediaVariant, signal: AbortSignal, refresh: () => void) {
  const original = await privateBlob(entity, variant, signal, refresh);
  signal.throwIfAborted();
  if (original.type.split(';')[0] !== 'image/jxl') return URL.createObjectURL(original);
  for (const candidate of ['original', 'webp', 'avif'] as const) {
    const blob = candidate === 'original' ? original : await privateBlob(entity, candidate, signal, refresh);
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      signal.throwIfAborted();
      return url;
    } catch {
      URL.revokeObjectURL(url);
      signal.throwIfAborted();
    }
  }
  throw Error('Preview unavailable');
}

// Decode private Candy in an isolated Image. Only a rasterized PNG reaches the
// sticker mask, even for a large server-sanitized SVG.
async function bitmap(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  const scale = 256 / Math.max(image.naturalWidth, image.naturalHeight);
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png') as `data:image/png;base64,${string}`;
}

export function usePrivateMedia(library: Library, item: LibraryItem, variant?: MediaVariant) {
  const [result, set] = useState<{ item: LibraryItem; variant: MediaVariant; src?: string;
    sticker?: Awaited<ReturnType<typeof bitmap>> }>();
  useEffect(() => {
    if (!variant || !library.online) return;
    const controller = new AbortController();
    let src: string | undefined;
    void previewUrl(item.entity_id, variant, controller.signal, library.refresh).then(async url => {
      if (controller.signal.aborted) return URL.revokeObjectURL(url);
      src = url;
      const sticker = variant === 'candy' ? await bitmap(src) : undefined;
      if (!controller.signal.aborted) set({ item, variant, src, sticker });
    }).catch(() => { if (!controller.signal.aborted) set({ item, variant }); });
    return () => { controller.abort(); if (src) URL.revokeObjectURL(src); };
  }, [library, item, variant]);
  return library.online && result?.item === item && result.variant === variant ? result : undefined;
}

export function Media({ library, item }: { library: Library; item: LibraryItem }) {
  const voice = item.kind === 'voice';
  const [variant, choose] = useState<MediaVariant>(voice ? 'original' : 'webp');
  const result = usePrivateMedia(library, item, variant);
  if (!library.online) return <p>Connect to open the original.</p>;
  return <div className="source-media">
    {!voice && <div className="actions">{(['webp', 'avif', 'original'] as const).map(value =>
      <button key={value} aria-pressed={variant === value} onClick={() => choose(value)}>{value}</button>)}</div>}
    {!result ? <p>Loading…</p> : !result.src ? <p>Preview unavailable.</p> : voice
      ? <audio controls src={result.src} />
      : <img alt="Private image" src={result.src} />}
  </div>;
}
