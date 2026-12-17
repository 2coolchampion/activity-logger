const modeKey = 'text-streamer';

const narrowKey = 'canvas-narrow';
type Tab = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type CanvasPrivacy = { streamer: boolean; narrow: boolean };

export function readPrivacy(storage: () => Tab = () => sessionStorage): CanvasPrivacy {
  try {
    const tab = storage();
    return { streamer: ['1', 'pending'].includes(tab.getItem(modeKey) ?? ''), narrow: tab.getItem(narrowKey) === '1' };
  } catch {
    return { streamer: true, narrow: true };
  }
}

export function togglePrivacy(
  privacy: CanvasPrivacy,
  key: keyof CanvasPrivacy,
  apply: (next: CanvasPrivacy) => void,
  storage: () => Tab = () => sessionStorage,
) {
  const next = { ...privacy, [key]: !privacy[key] };
  apply(next);
  try {
    const tab = storage();
    if (key === 'streamer') {
      if (next.streamer) tab.removeItem('text-selection');
      tab.setItem(modeKey, next.streamer ? '1' : '0');
    } else tab.setItem(narrowKey, next.narrow ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}
