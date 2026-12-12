import { stabilizePeriphery } from './hysteresis.ts';
import type { LayoutEngine, LayoutInput, LayoutPlacement, RankedCandidate } from './types.ts';

const gap = 14;
type Box = Omit<LayoutPlacement, 'entityId' | 'order'>;

function centerBoxes(items: RankedCandidate[], width: number, height: number, ch: number) {
  const available = Math.max(0, width - gap * Math.max(0, items.length - 1));
  const minimums = items.map(item => item.kind === 'note' ? 60 * ch
    : Math.max(item.minWidth ?? 0, (item.minHeight ?? 0) * (item.aspectRatio ?? 1)));
  const reserved = minimums.reduce((sum, min) => sum + min, 0);
  const notes = items.filter(item => item.kind === 'note').length;
  const extra = Math.max(0, available - reserved) / Math.max(1, items.length);
  // Keep app inputs operable even if that requires horizontal scrolling.
  const noteWidth = reserved > available && notes
    ? Math.max(Math.min(120, available / notes), 60 * ch + (available - reserved) / notes)
    : Math.min(66 * ch, 60 * ch + extra);
  const boxes = items.map((item, i) => {
    const min = minimums[i]!;
    if (item.kind === 'note') return { width: noteWidth, height };
    const ratio = item.aspectRatio ?? 1;
    const w = Math.max(min, Math.min(height * ratio, min + extra));
    return { width: w, height: w / ratio };
  });
  const total = boxes.reduce((sum, b) => sum + b.width + gap, -gap);
  let x = Math.max(0, (width - total) / 2);
  return boxes.map(box => {
    const result = { ...box, x, y: Math.max(0, (height - box.height) / 2) };
    x += box.width + gap;
    return result;
  });
}

// Fill two mirrored rails from the middle out. Reserve the outer strip for Candy.
function rails(space: number, width: number, height: number, railOnly: boolean): Box[] {
  const slots: Box[] = [];
  function column(offset: number, w: number, h: number, lod: Box['lod'], z: number) {
    const previews = lod === 'card' && height >= h + 2 * (84 + gap);
    const count = Math.floor((height + gap - (previews ? 2 * (84 + gap) : 0)) / (h + gap));
    const rows = Array.from({ length: count }, (_, i) => (height - h) / 2 + (i - (count - 1) / 2) * (h + gap));
    rows.sort((a, b) => Math.abs(a + h / 2 - height / 2) - Math.abs(b + h / 2 - height / 2));
    if (previews) {
      for (const x of [offset, width - offset - w])
        for (const y of [0, height - 84])
          slots.push({ x, y, width: w, height: 84, lod: 'preview', z: 2, slot: 'periphery' });
    }
    for (const y of rows) {
      for (const x of [offset, width - offset - w])
        slots.push({ x, y, width: w, height: h, lod, z, slot: 'periphery' });
    }
  }
  if (space < 52) return slots;
  if (railOnly) column(0, Math.min(space, 210), 80, 'preview', 2);
  else {
    const outer = space >= 242 ? 88 : 0;
    const inner = Math.min(250, space - outer);
    if (inner >= 154 && height >= 148) {
      column(space - inner, inner, 148, 'card', 3);
    } else if (inner >= 104 && height >= 84) column(space - inner, inner, 84, 'preview', 2);
    else column(0, Math.min(84, space), 54, 'candy', 1);
    if (outer && height >= 84) column(space - inner - outer, outer - gap, 54, 'candy', 1);
  }
  return slots.sort((a, b) => b.z - a.z);
}

function grouped(input: LayoutInput, width: number, place: (id: string, box: Box) => void) {
  const list = input.mode === 'compact-list';
  const groups = list ? input.compactBuckets : input.searchClusters;
  const columns = list ? 1 : Math.max(1, Math.floor((width + gap) / 275));
  const w = (width + gap) / columns - gap;
  const height = list ? 52 : 126;
  let y = 0;
  for (const group of groups ?? []) {
    if (!group.entityIds.length) continue;
    y += 36;
    group.entityIds.forEach((id, i) => place(id, {
      x: (i % columns) * (w + gap), y: y + Math.floor(i / columns) * (height + gap),
      width: w, height, z: 1, groupKey: group.key,
      lod: list ? 'preview' : 'card', slot: list ? 'list' : 'cluster',
    }));
    y += Math.ceil(group.entityIds.length / columns) * (height + gap) + gap;
  }
}

function engine(engineId: string, railOnly: boolean): LayoutEngine {
  return input => {
    const { viewport, mode } = input;
    const padding = Math.max(0, Math.min(viewport.padding ?? 16, viewport.width / 4, viewport.height / 4));
    const width = viewport.width - 2 * padding, height = viewport.height - 2 * padding;
    const candidates = new Map(input.rankedCandidates.map(item => [item.entityId, item]));
    const focusIds = [...new Set(input.focusIds)].filter(id => candidates.has(id))
      .slice(0, Math.min(2, Math.max(1, input.maxFocusSlots ?? 2)));
    const placements: LayoutPlacement[] = [];
    const overflowIds: string[] = [];
    function place(entityId: string, box: Box) {
      if (!candidates.has(entityId)) return;
      placements.push({ ...box, entityId, x: box.x + padding, y: box.y + padding, order: placements.length });
    }
    if (mode !== 'focus') grouped(input, width, place);
    else {
      const centers = centerBoxes(focusIds.map(id => candidates.get(id)!), width, height, viewport.chPx ?? 9);
      centers.forEach((box, i) => place(focusIds[i]!, { ...box, z: 4, lod: 'focus', slot: 'center' }));
      const space = (centers[0]?.x ?? width / 2) - gap;
      const slots = rails(space, width, height, railOnly);
      stabilizePeriphery(input, focusIds).forEach((item, i) => {
        const slot = slots[i];
        if (slot) place(item.entityId, slot);
        else overflowIds.push(item.entityId);
      });
    }
    return { engineId, mode, placements, focusIds, overflowIds };
  };
}
export const centerOriginLayoutEngine = engine('center-origin', false);
export const railLayoutEngine = engine('rail', true);
