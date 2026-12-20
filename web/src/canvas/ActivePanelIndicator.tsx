import { useLayoutEffect, useRef, useState } from 'react';

const gap = 2;
const arcLength = 42;
const strokeWidth = 3;

// The card border is the inner contour. Extend both tangents equally so
// the midpoint of the painted dash always sits at the corner's diagonal.
export function cornerGeometry(innerRadius: number, replacing: boolean) {
  const radius = innerRadius + gap;
  const length = arcLength * (replacing ? 3 : 1);
  const reach = radius + (arcLength * 3 - (Math.PI * radius) / 2) / 2;
  return { radius, length, reach, offset: (length - arcLength * 3) / 2 };
}

export function ActivePanelIndicator({
  isActive,
  paneCount,
  replacing,
}: {
  isActive: boolean;
  paneCount: number;
  replacing: boolean;
}) {
  return isActive && paneCount === 2 ? <Handles replacing={replacing} /> : null;
}

function Handles({ replacing }: { replacing: boolean }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState({ radius: 18, border: 1 });
  useLayoutEffect(() => {
    const style = getComputedStyle(frame.current!.parentElement!);
    setSize({ radius: parseFloat(style.borderTopLeftRadius), border: parseFloat(style.borderTopWidth) });
  }, []);
  const { radius, length, reach, offset } = cornerGeometry(size.radius, replacing);
  const path = `M0 ${reach} V${radius} A${radius} ${radius} 0 0 1 ${radius} 0 H${reach}`;
  return (
    <span className="panel-handles" ref={frame} aria-hidden="true" style={{ inset: -gap - size.border }}>
      {['nw', 'ne', 'se', 'sw'].map((corner) => (
        <svg
          key={corner}
          className={corner}
          width={reach}
          height={reach}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
        >
          <path d={path} strokeDasharray={length + ' ' + arcLength * 3} strokeDashoffset={offset} />
        </svg>
      ))}
    </span>
  );
}
