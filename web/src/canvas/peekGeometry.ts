type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

// Keep the outer rail available for browsing. Prefer the corresponding pane's
// visible interior, even when the other pane is the active replacement target.
export function peekGeometry(viewport: Pick<Box, 'width' | 'height'>, panels: Box[], origin?: Box) {
  const leftSide = origin && origin.left + origin.width / 2 < viewport.width / 2;
  const spaces = panels
    .flatMap((panel) => {
      const inset = Math.min(26, panel.width * 0.045);
      const left = Math.max(8, panel.left + inset);
      const right = Math.min(viewport.width - 8, panel.left + panel.width - inset);
      const top = Math.max(64, panel.top + inset);
      const bottom = Math.min(viewport.height - 14, panel.top + panel.height - inset);
      return right - left >= 200 && bottom - top >= 180 ? [{ left, right, top, bottom }] : [];
    })
    .sort((a, b) => a.left - b.left);
  const space = spaces.at(leftSide ? 0 : -1);
  if (space) {
    const width = Math.min(460, space.right - space.left);
    const height = Math.min(380, space.bottom - space.top);
    return {
      width,
      height,
      left: leftSide ? space.left : space.right - width,
      top: clamp((origin?.top ?? space.top) - 30, space.top, space.bottom - height),
    };
  }
  const width = Math.min(456, viewport.width - 16);
  const height = Math.min(390, viewport.height * 0.52);
  const x = origin
    ? leftSide
      ? origin.left + origin.width + 12
      : origin.left - width - 12
    : (viewport.width - width) / 2;
  const y = origin ? origin.top + origin.height / 2 : viewport.height / 2;
  return {
    width,
    height,
    left: clamp(x, 8, viewport.width - width - 8),
    top: clamp(y - height / 2, 8, viewport.height - height - 8),
  };
}
