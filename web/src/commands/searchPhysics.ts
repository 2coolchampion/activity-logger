const idleDelayMs = 550;
const beatMs = 1060;
const weakBeatRatio = .25;
const crispChars = 10;
const blurTailChars = 7;
const speed = .85;
const pushImpulse = 1.5;
const glideMs = 240;
const length = crispChars + blurTailChars;
const duration = length * 50 / speed;

export function smooth(n: number) {
  const t = Math.max(0, Math.min(1, n));
  return t * t * (3 - 2 * t);
}

type Pulse = {
  born: number;
  strength: number;
  points: number[];
  updatedAt: number;
  offset: number;
  velocity: number;
};
export type Wave = { x: number; origin: number; direction: number; tail: number; alpha: number };

function sample(pulse: Pulse, now: number): Wave {
  const progress = (now - pulse.born) / duration;
  const points = pulse.points;
  const distance = progress * (points.length - 1);
  const index = Math.floor(distance);
  const nominal = points[index] + (points[index + 1] - points[index]) * (distance - index);
  // Integrate the exponentially decaying extra velocity independently of
  // frame rate. The blur and expiry still use the original launch time.
  const decay = Math.exp(-(now - pulse.updatedAt) / glideMs);
  pulse.offset += pulse.velocity * glideMs * (1 - decay);
  pulse.velocity *= decay;
  pulse.updatedAt = now;
  const x = nominal + pulse.offset;
  const tail = smooth((progress * length - crispChars) / blurTailChars);
  return { origin: points[0], direction: Math.sign(points.at(-1)! - points[0]), x, tail,
    alpha: pulse.strength * (1 - tail) * (1 - smooth((progress - .88) / .12)) };
}

export function searchPhysics() {
  let active: Pulse[] = [];
  let beat = 0;
  let next: number | undefined;
  let idleAt = 0;

  function activity(now: number, from?: number, to?: number) {
    idleAt = now + idleDelayMs;
    next = idleAt;
    if (from === undefined || to === undefined || from === to) return;
    const side = Math.sign(to - from);
    for (const pulse of active) {
      if (now - pulse.born >= duration) continue;
      const wave = sample(pulse, now);
      if (wave.direction !== side || (wave.x - from) * side < 0 || (to - wave.x) * side < 0) continue;
      // Carry the crest just past the caret, then let the sweep add momentum (px/ms).
      pulse.offset += to - wave.x + side * 2.5;
      pulse.velocity += pushImpulse * (side * .12 * speed + (to - from) / 220);
    }
  }

  // A selection, composition or loss of focus suspends emission only.
  function frame(now: number, paths: number[][] | null) {
    if (!paths) next = undefined;
    else next ??= Math.max(now, idleAt);
    if (paths && next !== undefined && now >= next) {
      const skipped = Math.floor((now - next) / beatMs);
      const born = next + skipped * beatMs;
      beat = (beat + skipped + 1) % 4;
      const strength = beat === 0 ? 1 : weakBeatRatio;
      for (const points of paths) {
        if (points.length > 1) active.push({ born, strength, points, updatedAt: born, offset: 0, velocity: 0 });
      }
      next = born + beatMs;
    }
    active = active.filter(p => now - p.born < duration);
    const waves = active.map(p => sample(p, now));
    const accent = active.find(p => p.strength === 1);
    const glint = accent ? 1 - smooth((now - accent.born) / (beatMs * .62)) : 0;
    return { waves, caret: now < idleAt || next === undefined || now < next - beatMs / 2, glint };
  }
  return { frame, activity };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// Only measure the portion within reach of either wave. Range preserves real
// advances, including kerning, emoji and combining marks. Strip off the scale
// of the palette's opening transition before converting to pill coordinates.
export function measure(field: HTMLInputElement, ruler: HTMLElement) {
  const empty = !field.value;
  const text = field.value || field.placeholder.match(/^\s*\S+(?:\s+\S+){0,2}/u)?.[0] || '';
  if (ruler.textContent !== text) ruler.textContent = text;
  const origin = ruler.getBoundingClientRect().left;
  const scale = field.getBoundingClientRect().width / field.offsetWidth || 1;
  const range = new Range();
  function x(index: number) {
    if (!ruler.firstChild) return 0;
    range.setStart(ruler.firstChild, index);
    range.collapse(true);
    return (range.getBoundingClientRect().left - origin) / scale;
  }
  const index = (field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd) ?? 0;
  const start = x(index);
  const segments = graphemes.segment(text);
  function path(sign: number) {
    const positions = [start];
    let offset = index;
    while (empty || positions.length <= length) {
      const part = segments.containing(sign < 0 ? offset - 1 : offset);
      if (!part) break;
      offset = sign < 0 ? part.index : part.index + part.segment.length;
      positions.push(x(offset));
    }
    // Continue past a short query into the surrounding glass.
    if (!empty && positions.length > 1) {
      const direction = Math.sign(positions.at(-1)! - start) || sign;
      while (positions.length <= length) positions.push(positions.at(-1)! + direction * 10);
    }
    return positions;
  }
  return { start, text, paths: [path(-1), path(1)] };
}
