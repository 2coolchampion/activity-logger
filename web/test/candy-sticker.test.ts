import { expect, test, vi } from 'vitest';
import { saveCandy } from '../src/candy/CandyControls';
import { validateSvg } from '../src/candy/svg';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { materials, preview } from '../src/candy/materials';
import CandySticker from '../src/candy/CandySticker';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
test('accepts 8192 UTF-8 bytes and rejects 8193 at ingest', () => {
  const exact = svg.padEnd(8192);
  expect(validateSvg(exact)).toHaveProperty('src', expect.stringMatching(/^data:image\/svg\+xml/));
  expect(validateSvg(exact + ' ')).toHaveProperty('error', expect.stringContaining('8192'));
  expect(validateSvg(exact.slice(1) + 'é')).toHaveProperty('error', expect.stringContaining('8192'));
});

test.each(['<script>alert(1)</script>', '<g onload="alert(1)"/>', '<foreignObject/>',
  '<image href="https://example.org"/>', '<use xlink:href="#x"/>', '<style/>',
  '<animate/>', '<path fill="url(https://example.org)"/>', '<path style="fill:red"/>',
  '<!DOCTYPE svg>', '<?xml-stylesheet?>', '<g>', '</svg><svg>', '<path fill="&#117;rl(#a)"/>',
])('rejects unsafe or malformed markup %s', markup => {
  expect(validateSvg(svg.replace('</svg>', markup + '</svg>'))).toHaveProperty('error');
});

test('all five finishes reuse the same image and its alpha mask', () => {
  expect(Object.keys(materials)).toEqual(['chrome-holo', 'matte-vinyl', 'frosted-glass', 'embossed-metal', 'retro-crt']);
  const source = preview(['project'], { svg })!.src;
  for (const material of Object.keys(materials)) {
    const html = renderToStaticMarkup(createElement(CandySticker, { traits: ['project'], candy: { material, svg } }));
    expect(html).toContain('data-material="' + material + '"');
    expect(html).toContain('mask-image');
    expect(html.split(source)).toHaveLength(3);
    expect(html).not.toContain('<svg');
  }
  expect(readFileSync(new URL('../src/candy/CandySticker.tsx', import.meta.url), 'utf8'))
    .not.toContain('dangerouslySetInnerHTML');
});

test('invalid cached Traits fall back to catalog, privacy precedes reading SVG', () => {
  for (const invalid of [svg.padEnd(8193), '<svg onload="alert(1)"/>', 42]) {
    const item = preview(['project'], { svg: invalid, material: '__proto__' })!;
    expect(item.error).toBeTruthy();
    expect(item.src).toBe(preview(['project'], {})!.src);
  }
  const candy = { isSecret: true, get svg(): string { throw Error('private'); } };
  expect(preview(['journal'], candy, true)).toBeNull();
  expect(renderToStaticMarkup(createElement(CandySticker, { traits: ['#secret'], masked: true }))).toBe('');
});

test('packaged logos and transparent PNGs use their own masks and reject arbitrary asset URLs', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
  for (const asset of ['/journal.svg', png] as const) {
    const html = renderToStaticMarkup(createElement(CandySticker, { traits: [], asset }));
    expect(html).toContain('src="' + asset + '"');
    expect(html).toContain('mask-image:url(&quot;' + asset + '&quot;)');
  }
  const html = renderToStaticMarkup(createElement(CandySticker, { traits: [], asset: 'data:image/png;base64,invalid' }));
  expect(html).not.toContain('invalid');
});

test('a manual material survives a category or material Trait change', () => {
  const traits = ['project', 'retro-crt'];
  expect(preview(traits)!.material).toBe('retro-crt');
  expect(preview(traits, { material: 'matte-vinyl' })!.material).toBe('matte-vinyl');
  expect(preview(traits)!.src).toBe(preview(['project'])!.src);
});

test('Candy edits and resets merge only the changed field with the latest stored Trait', () => {
  const key = 'client:web-canvas:candy:field';
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: data.get.bind(data), setItem: data.set.bind(data) });
  try {
    data.set(key, JSON.stringify({ svg }));
    saveCandy('field', { material: 'retro-crt' });
    expect(JSON.parse(data.get(key)!)).toEqual({ svg, material: 'retro-crt' });
    data.set(key, JSON.stringify({ material: 'chrome-holo', isSecret: true }));
    saveCandy('field', { svg });
    expect(JSON.parse(data.get(key)!)).toEqual({ svg, material: 'chrome-holo', isSecret: true });
    saveCandy('field', { svg: undefined });
    expect(JSON.parse(data.get(key)!)).toEqual({ material: 'chrome-holo', isSecret: true });
    saveCandy('field', { material: undefined });
    expect(JSON.parse(data.get(key)!)).toEqual({ isSecret: true });
  } finally {
    vi.unstubAllGlobals();
  }
});
