import { expect, test } from 'vitest';
import { layoutCanvas, type LayoutPlacement } from '../src/layout.ts';

const ids = Array.from({ length: 100 }, (_, i) => String(i));
const viewport = { width: 1920, height: 900, chPx: 10 };

function disjoint(placements: LayoutPlacement[]) {
  placements.forEach((a, i) => {
    for (const b of placements.slice(i + 1)) {
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    }
  });
}

test('the editor stays centered and surrounding tiles follow the supplied order', () => {
  const placements = layoutCanvas(viewport, ['0'], ids);
  expect(placements[0]).toMatchObject({ width: 660, height: 868, y: 16, x: 630 });
  expect(new Set(placements.map(p => p.kind))).toEqual(new Set(['center', 'summary', 'preview']));
  expect(placements.map(p => p.entityId)).toEqual(ids.slice(0, placements.length));
  disjoint(placements);
});

test('at most two distinct editors share the available width', () => {
  for (const width of [320, 800, 1254, 1350, 1800, 2400]) {
    const placements = layoutCanvas({ ...viewport, width }, ['missing', '2', '2', '1', '0'], ids);
    const centers = placements.filter(p => p.kind === 'center');
    expect(centers.map(p => p.entityId)).toEqual(['2', '1']);
    for (const box of centers) expect(box.width).toBe(Math.min((width - 46) / 2, 660));
    disjoint(placements);
  }
  expect(layoutCanvas({ ...viewport, width: 500 }, ['0'], ids)).toHaveLength(1);
  expect(layoutCanvas(viewport, ['missing'], ids)).toEqual([]);
});
