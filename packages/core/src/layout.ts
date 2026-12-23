export interface LayoutPlacement {
  entityId: string;
  kind: 'center' | 'summary' | 'preview';
  x: number;
  y: number;
  width: number;
  height: number;
}

const gap = 14;

// Place one or two editors, then fill mirrored columns in the supplied entity order.
export function layoutCanvas(
  viewport: { width: number; height: number; chPx: number },
  focusIds: readonly string[],
  entityIds: readonly string[],
): LayoutPlacement[] {
  if (!viewport.width) return [];
  const padding = Math.min(16, viewport.width / 4, viewport.height / 4);
  const width = viewport.width - 2 * padding;
  const height = viewport.height - 2 * padding;
  const centers = [...new Set(focusIds)].filter(id => entityIds.includes(id)).slice(0, 2);
  if (!centers.length) return [];

  const gaps = gap * (centers.length - 1);
  const paneWidth = Math.min(66 * viewport.chPx, Math.max(0, width - gaps) / centers.length);
  const margin = Math.max(0, (width - gaps - paneWidth * centers.length) / 2);
  const placements: LayoutPlacement[] = centers.map((entityId, i) => ({
    entityId, kind: 'center', x: padding + margin + i * (paneWidth + gap), y: padding, width: paneWidth, height,
  }));

  const tileWidth = Math.min(margin - gap, 250);
  if (tileWidth < 104) return placements;
  const summary = tileWidth >= 154 && height >= 148;
  const tileHeight = summary ? 148 : 84;
  const edgePreviews = summary && height >= tileHeight + 2 * (84 + gap);
  const available = height - (edgePreviews ? 2 * (84 + gap) : 0);
  const count = Math.floor((available + gap) / (tileHeight + gap));
  const rows = Array.from({ length: count }, (_, i) => i - (count - 1) / 2);
  rows.sort((a, b) => Math.abs(a) - Math.abs(b));

  const remaining = entityIds.filter(id => !centers.includes(id));
  let next = 0;
  const columns = [margin - gap - tileWidth, width - margin + gap];
  function place(x: number, y: number, height: number, kind: 'summary' | 'preview') {
    const entityId = remaining[next++];
    if (entityId !== undefined) placements.push({ entityId, kind, x: padding + x, y: padding + y, width: tileWidth, height });
  }
  for (const row of rows) {
    const y = (height - tileHeight) / 2 + row * (tileHeight + gap);
    for (const x of columns) place(x, y, tileHeight, summary ? 'summary' : 'preview');
  }
  if (edgePreviews) {
    for (const x of columns) {
      place(x, 0, 84, 'preview');
      place(x, height - 84, 84, 'preview');
    }
  }
  return placements;
}
