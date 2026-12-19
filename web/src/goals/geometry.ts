export type Point = { x: number; y: number };
export type Camera = { panX: number; panY: number; zoom: number };
export const initialCamera = { panX: 40, panY: 132, zoom: 1 };
export const width = 200, height = 88;
export function world(camera: Camera, point: Point) {
  return { x: (point.x - camera.panX) / camera.zoom, y: (point.y - camera.panY) / camera.zoom };
}

export function zoomAt(camera: Camera, point: Point, scale: number, destination = point) {
  const origin = world(camera, point);
  const zoom = Math.max(.25, Math.min(3, scale));
  return { panX: destination.x - origin.x * zoom, panY: destination.y - origin.y * zoom, zoom };
}

export function move(start: Point, dx: number, dy: number, zoom = 1) {
  const limit = (n: number) => Math.max(-100000, Math.min(100000, Math.round(n)));
  return { x: limit(start.x + dx / zoom), y: limit(start.y + dy / zoom) };
}

// Leave room for a two-line label, the output control and the arrowhead.
export const columnStep = width + 216;
const rowStep = height + 88;

export function freeCell(points: Point[], columns = 3) {
  for (let i = 0; ; i++) {
    const x = (i % columns) * columnStep, y = Math.floor(i / columns) * rowStep;
    if (points.every(p => Math.abs(p.x - x) >= columnStep || Math.abs(p.y - y) >= rowStep))
      return { x, y };
  }
}

function roundedPath(points: Point[]) {
  const xy = (p: Point) => p.x + ' ' + p.y;
  let path = 'M ' + xy(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i], before = points[i - 1], after = points[i + 1];
    const distance = (q: Point) => Math.hypot(q.x - p.x, q.y - p.y);
    const radius = Math.min(10, distance(before) / 2, distance(after) / 2);
    const inset = (q: Point) => xy({
      x: p.x + Math.sign(q.x - p.x) * radius,
      y: p.y + Math.sign(q.y - p.y) * radius,
    });
    path += ' L ' + inset(before) + ' Q ' + xy(p) + ' ' + inset(after);
  }
  return path + ' L ' + xy(points[points.length - 1]);
}

// Route in (along, across) coordinates so all four directions share the same bends.
export function connectorRoute(a: Point, b: Point, nodes: Iterable<Point> = [], reciprocal = false) {
  const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
  const horizontal = dx >= width ? dx >= dy : dy < height && dx / width >= dy / height;
  const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
  const length = horizontal ? width : height, breadth = horizontal ? height : width;
  const point = (u: number, v: number) => horizontal ? { x: u, y: v } : { x: v, y: u };
  const direction = Math.sign(b[along] - a[along]) || 1;
  const start = a[along] + (direction > 0 ? length : 0);
  const end = b[along] + (direction < 0 ? length : 0);
  const first = a[across] + breadth / 2, last = b[across] + breadth / 2;
  const from = point(start, first), to = point(end, last);
  const mid = (start + end) / 2, center = (first + last) / 2;
  const gap = (end - start) * direction;
  const side = horizontal ? -direction : reciprocal ? direction : 1;
  const clearance = horizontal ? 30 : 96;
  const low = Math.min(first, last), high = Math.max(first, last);
  let bends: Point[] = [];
  let label = center;
  let leader: string | undefined;

  // When skipping over a member, use the channel beside the row or column.
  // Limit both stubs to half the free space at the nearest obstruction.
  let stub = Infinity;
  for (const node of nodes) {
    if (node[across] > high || node[across] + breadth < low) continue;
    const left = node[along] - Math.min(start, end);
    const right = Math.max(start, end) - node[along] - length;
    if (left <= 0 || right <= 0) continue;
    stub = Math.min(stub, left / 2, right / 2);
    label = side < 0 ? Math.min(label, node[across] - clearance) : Math.max(label, node[across] + breadth + clearance);
  }
  if (Number.isFinite(stub)) {
    const step = direction * Math.min(stub, 44);
    label = side < 0 ? Math.min(label, low - clearance) : Math.max(label, high + clearance);
    bends = [point(start + step, first), point(start + step, label), point(end - step, label), point(end - step, last)];
  } else {
    if (gap > 0 && high - low > 4) bends = [point(mid, first), point(mid, last)];
    // Older 24px gaps cannot fit a label. Keep the short link straight and
    // attach its caption with a leader instead of obscuring either control.
    if (gap < (horizontal ? 112 : 64))
      label = (side < 0 ? low : high) + side * (breadth / 2 + clearance);
    else if (reciprocal) label += side * (horizontal ? 27 : 92);
    if (label !== center) leader = roundedPath([point(mid, center), point(mid, label)]);
  }
  const maxWidth = horizontal && gap >= 112 ? Math.min(176, gap - 40) : 176;
  return { ...point(mid, label), maxWidth, leader, path: roundedPath([from, ...bends, to]) };
}
