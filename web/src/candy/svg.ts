const invalid = { error: 'Use a static SVG with only basic shapes, solid colors and no links or scripts.' };
const namespace = 'http://www.w3.org/2000/svg';
const attributes = {
  svg: ['xmlns', 'viewBox', 'width', 'height'],
  g: [],
  path: ['d'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  rect: ['x', 'y', 'rx', 'ry', 'width', 'height'],
  line: ['x1', 'x2', 'y1', 'y2'],
  polygon: ['points'],
  polyline: ['points'],
};
const common = ['fill', 'stroke', 'stroke-width', 'opacity', 'fill-rule', 'stroke-linecap', 'stroke-linejoin'];

function safeValue(key: string, value: string) {
  switch (key) {
    case 'xmlns': return value === namespace;
    case 'fill': case 'stroke': return /^(?:#[a-fA-F0-9]{3,4}|#[a-fA-F0-9]{6}(?:[a-fA-F0-9]{2})?|[a-zA-Z]+)$/.test(value);
    case 'fill-rule': return /^(evenodd|nonzero)$/.test(value);
    case 'stroke-linecap': return /^(round|butt|square)$/.test(value);
    case 'stroke-linejoin': return /^(round|miter|bevel)$/.test(value);
    case 'd': return /^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+ \t\n\r-]+$/.test(value);
    case 'points': return /^[0-9eE.,+ \t\n\r-]+$/.test(value);
    case 'viewBox': {
      const box = value.trim().split(/[ ,\t\n\r]+/).map(Number);
      return box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0;
    }
    default: return /^-?(?:\d+\.?\d*|\.\d+)%?$/.test(value);
  }
}

// Recognize a small static shape language. Rebuild from accepted tokens only,
// without parsing untrusted XML into a browser document or resolving entities.
export function validateSvg(source: unknown): { src: string } | { error: string } {
  if (typeof source !== 'string') return invalid;
  if (source.length > 8192 || new TextEncoder().encode(source).length > 8192)
    return { error: 'SVG exceeds the 8192-byte limit.' };
  if (/[^\x20-\x7e\t\n\r]|&/.test(source)) return invalid;
  let rest = source.trim();
  let clean = '';
  const stack: string[] = [];
  while (rest) {
    const tag = /^<(\/?)([a-z]+)([^<>]*)>/.exec(rest);
    if (!tag || !Object.hasOwn(attributes, tag[2])) return invalid;
    const [, closing, name, raw] = tag;
    rest = rest.slice(tag[0].length).trimStart();
    if (closing) {
      if (raw.trim() || stack.pop() !== name) return invalid;
      clean += '</' + name + '>';
      continue;
    }
    const parent = stack.at(-1);
    if (!parent && (clean || name !== 'svg')) return invalid;
    if (parent && (name === 'svg' || (parent !== 'svg' && parent !== 'g'))) return invalid;
    const empty = raw.endsWith('/');
    let tail = (empty ? raw.slice(0, -1) : raw).trimEnd();
    const allowed: readonly string[] = attributes[name as keyof typeof attributes];
    const seen = new Set<string>();
    clean += '<' + name;
    while (tail) {
      const attr = /^\s+([a-zA-Z0-9-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tail);
      if (!attr) return invalid;
      const key = attr[1], value = attr[2] ?? attr[3];
      if (seen.has(key) || !(allowed.includes(key) || common.includes(key)) || !safeValue(key, value))
        return invalid;
      seen.add(key);
      clean += ' ' + key + '="' + value + '"';
      tail = tail.slice(attr[0].length);
    }
    if (name === 'svg' && !seen.has('xmlns')) clean += ' xmlns="' + namespace + '"';
    if (!empty) stack.push(name);
    clean += empty ? '/>' : '>';
  }
  if (!clean || stack.length) return invalid;
  return { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(clean) };
}
