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

export function freeCell(points: Point[], columns = 3) {
  for (let i = 0; ; i++) {
    const x = (i % columns) * (width + 24), y = Math.floor(i / columns) * (height + 24);
    if (points.every(p => Math.abs(p.x - x) >= width + 24 || Math.abs(p.y - y) >= height + 24))
      return { x, y };
  }
}
