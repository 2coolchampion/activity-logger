import { useEffect, useRef, type ReactNode } from 'react';
import './palette.css';

export function StatusPill({ label, state, open, toggle, children }: {
  label: string; state: 'checking' | 'ok' | 'offline'; open: boolean; toggle: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) toggle(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, toggle]);
  return <div className="status-corner" ref={ref}>
    <button className="status-pill" aria-expanded={open} aria-label={label} onClick={toggle}>
      <span className="dot" data-state={state} />
    </button>
    {!open && <span role="tooltip">{label}</span>}
    {open && <div className="status-popover squircle-md">
      <strong>{label}</strong>
      {children}
    </div>}
  </div>;
}
