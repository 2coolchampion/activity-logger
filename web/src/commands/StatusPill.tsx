import { useComponentRef } from '../learn/registry';
import { useContext, useEffect, useRef } from 'react';
import type { CanvasPrivacy } from '../canvas/privacy';
import { PullStatusContext, type Library } from '../library/LibraryGate';

export function StatusPill({ library, privacy, open, toggle }: {
  library: Library; privacy: CanvasPrivacy; open: boolean; toggle: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { online, refreshing } = library;
  const pullStatus = useContext(PullStatusContext);
  const checking = refreshing || pullStatus === 'checking';
  const failed = pullStatus === 'failed';
  const status = checking ? 'Checking sync…' : !online ? 'Offline · Cached copy'
    : failed ? 'Sync failed · Cached copy' : 'Synced · Online';
  const label = [status, privacy.streamer && 'Streamer Mode', privacy.narrow && 'Narrow access'].filter(Boolean).join(' · ');
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) toggle(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, toggle]);
  const pill = useComponentRef('status.pill', privacy.streamer || privacy.narrow ? 'masked' :
    checking ? 'checking' : online && !failed ? 'online' : 'offline');
  return <div className="status-corner" ref={ref}>
    <button ref={pill} className="status-pill" aria-expanded={open} aria-label={label} onClick={toggle}>
      <span className="dot" data-state={checking ? 'checking' : online && !failed ? 'ok' : 'offline'} />
      {(privacy.streamer || privacy.narrow) && <svg width="14" height="16" viewBox="0 0 16 18" aria-hidden="true">
        <path fill="none" stroke="currentColor" strokeWidth="1.5" d="M8 1L15 4V8Q15 13 8 17Q1 13 1 8V4Z" />
      </svg>}
    </button>
    {!open && <span role="tooltip">{label}</span>}
    {open && <div className="status-popover squircle-md">
      <strong>{label}</strong>
      <p>{checking ? 'Checking access and updates.' : online && !failed ? 'Library is up to date.'
        : 'Showing the last authorized sync until session expiry.'}</p>
      <button disabled={!online || checking} onClick={() => { toggle(); library.refresh(); }}>Refresh library</button>
    </div>}
    {failed && <span role="alert" className="sr-only">Library sync failed. Check your connection and refresh.</span>}
  </div>;
}
