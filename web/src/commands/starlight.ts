import { smooth, type Wave } from './searchPhysics';

function seedStars(width: number, height: number) {
  let seed = 4127;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  // Stable positions and variation, including while the dialog changes width.
  return Array.from({ length: Math.round(width * 21 / 170) }, (_, i) => ({
    x: 5 + ((i * .61803398875 + .13) % 1) * (width - 10),
    y: 4 + random() * (height - 8),
    radius: .48 + random() ** 2 * .61,
    lag: random() * 2 - 1,
    decay: .68 + random() * .7,
    light: 0,
  }));
}

type Star = ReturnType<typeof seedStars>[number];

function connect(stars: Star[]) {
  const edges: { a: Star; b: Star; weight: number }[] = [];
  for (const a of stars) {
    const near = stars.filter(b => a !== b && Math.abs(a.x - b.x) < 48)
      .map(b => ({ b, distance: Math.hypot(a.x - b.x, a.y - b.y) }))
      .filter(link => link.distance < 48)
      .sort((l, r) => l.distance - r.distance);
    for (const { b, distance } of near.slice(0, 2)) {
      if (edges.some(edge => edge.a === b && edge.b === a)) continue;
      edges.push({ a, b, weight: 1 - .8 * (distance / 48) ** 2 });
    }
  }
  return edges;
}

export function scintillation(star: Pick<Star, 'x' | 'lag' | 'decay'>, waves: Wave[], offset = 0) {
  let light = 0;
  const x = star.x - offset;
  for (const wave of waves) {
    if (wave.direction * (x - wave.origin) < 0) continue;
    const delta = wave.direction * (wave.x - x) - star.lag * .65 * 22;
    const falloff = 10 * (delta < 0 ? .72 : star.decay * 1.55);
    light = Math.max(light, wave.alpha * smooth(1 - Math.abs(delta) / falloff) ** 2);
  }
  return light;
}

export function starfield(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  canvas.width = width * 2;
  canvas.height = height * 2;
  ctx.scale(2, 2);
  const stars = seedStars(width, height);
  const edges = connect(stars);

  function dot(context: CanvasRenderingContext2D, star: Star, radius: number, alpha: number) {
    context.globalAlpha = Math.min(1, alpha);
    context.beginPath();
    context.arc(star.x, star.y, radius, 0, Math.PI * 2);
    context.fill();
  }

  return (waves: Wave[], offset: number, dark: boolean) => {
    ctx.clearRect(0, 0, width, height);
    const blue = dark ? '#65adff' : '#1974ec';
    for (const star of stars) star.light = scintillation(star, waves, offset);
    ctx.strokeStyle = blue;
    ctx.lineWidth = .45;
    for (const { a, b, weight } of edges) {
      if (!a.light || !b.light) continue;
      ctx.globalAlpha = Math.sqrt(a.light * b.light) * .32 * weight * .52;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (const star of stars) {
      const { radius, light } = star;
      ctx.fillStyle = blue;
      dot(ctx, star, radius + light * .5, (dark ? .21 : .17) * radius + light);
      if (light > .2) {
        ctx.fillStyle = dark ? '#d4f3ff' : '#0057cf';
        dot(ctx, star, radius + .2, smooth((light - .2) / .65));
      }
    }
  };
}
