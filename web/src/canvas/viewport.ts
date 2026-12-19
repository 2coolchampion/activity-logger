import type { LayoutPlacement } from '@activity-logger/core/layout';

// Layout coordinates start after the scrollable header inset. The usable
// window therefore still starts at scrollTop in layout space.
export function stageViewport(width: number, height: number, style: Pick<CSSStyleDeclaration, 'paddingTop' | 'paddingBottom'>) {
  const top = parseFloat(style.paddingTop);
  const bottom = parseFloat(style.paddingBottom);
  return { width, height: Math.max(0, Math.floor(height - top - bottom)), top, bottom };
}

export function selectionScroll(active: Pick<LayoutPlacement, 'y' | 'height'>, y: number, height: number) {
  if (active.y >= y && active.y + active.height <= y + height) return y;
  return Math.max(0, active.y - Math.min(40, Math.max(0, height - active.height)));
}
