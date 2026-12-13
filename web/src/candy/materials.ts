import { validateSvg } from './svg';

export const materials = {
  'chrome-holo': 'Chrome Holo',
  'matte-vinyl': 'Matte Vinyl',
  'frosted-glass': 'Frosted Glass',
  'embossed-metal': 'Embossed Brass',
  'retro-crt': 'Retro CRT',
};
export type Material = keyof typeof materials;
export interface CandyTrait {
  material?: unknown;
  svg?: unknown;
  isSecret?: boolean;
}

const catalog = {
  journal: ['matte-vinyl', 'M8 4H37L48 15V54H8Z M35 6V18H46 M16 27H40 M16 36H40 M16 45H32'],
  project: ['chrome-holo', 'M29 3L37 20L56 23L42 36L45 55L29 46L12 55L16 36L2 23L21 20Z'],
  tool: ['retro-crt', 'M6 14H17L22 6H38L43 14H54Q58 14 58 18V48Q58 52 54 52H6Q2 52 2 48V18Q2 14 6 14 M42 32A12 12 0 1 0 18 32A12 12 0 1 0 42 32Z'],
  reference: ['frosted-glass', 'M4 15L21 5L39 15L56 5V45L39 55L21 45L4 55Z M21 5V45 M39 15V55'],
  other: ['embossed-metal', 'M30 2L57 28L30 58L3 28Z M30 16L42 28L30 42L18 28Z'],
} as const;

function icon(path: string) {
  return 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60"><path fill="#408880" fill-rule="evenodd" stroke="#173932" stroke-width="2" stroke-linejoin="round" d="' + path + '"/></svg>');
}

export function preview(traits: readonly string[], candy: CandyTrait = {}, masked = false) {
  if (masked && (candy.isSecret || traits.some(name => /^#?(secret|private)$/i.test(name)))) return null;
  const category = traits.find((t): t is keyof typeof catalog => Object.hasOwn(catalog, t)) ?? 'other';
  const [finish, path] = catalog[category];
  const selected = traits.find((t): t is Material => Object.hasOwn(materials, t));
  const material = typeof candy.material === 'string' && Object.hasOwn(materials, candy.material)
    ? candy.material as Material : selected ?? finish;
  const custom = candy.svg === undefined ? undefined : validateSvg(candy.svg);
  return {
    material,
    src: custom && 'src' in custom ? custom.src : icon(path),
    error: custom && 'error' in custom ? custom.error : undefined,
  };
}
