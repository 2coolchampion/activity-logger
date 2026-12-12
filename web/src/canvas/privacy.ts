import { isStreamerMode, setCanvasStreamerMode } from '../text-access';

const narrowKey = 'canvas-narrow';
type Tab = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type CanvasPrivacy = { streamer: boolean; narrow: boolean };

export function readPrivacy(storage: () => Tab = () => sessionStorage): CanvasPrivacy {
  try {
    const tab = storage();
    return { streamer: isStreamerMode(tab), narrow: tab.getItem(narrowKey) === '1' };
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
    if (key === 'streamer') setCanvasStreamerMode(tab, next.streamer);
    else tab.setItem(narrowKey, next.narrow ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}
