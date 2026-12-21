import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { LibraryProvider } from '@activity-logger/core';
import { GoogleGenAI, type Fetch } from '@google/genai/web';
import { decode } from 'fast-png';
import { z } from 'zod';
import { bounded, storeAsset, variant, type MediaBindings } from './library-media.ts';

type Generation = Parameters<NonNullable<LibraryProvider['generate']>>[0];
export type GeminiBindings = MediaBindings & {
  GEMINI_API_KEY?: string;
  GEMINI_PRICES?: string;
};

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid generation');
}

// Admit bounded still RGBA only. Verify the inflation limit before handing
// compressed chunks to the PNG decoder, which has no output ceiling of its own.
function alphaQuality(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  check(width && height && width <= 1024 && height <= 1024 &&
    png[24] === 8 && png[25] === 6 && png[28] === 0);
  const chunks = [];
  for (let pos = 8; pos < png.length;) {
    const size = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    check(pos + size + 12 <= png.length && (pos === 8 ? type === 'IHDR' && size === 13 :
      ['IDAT','IEND','sRGB','gAMA','cHRM','pHYs'].includes(type)));
    if (type === 'IDAT') chunks.push(png.subarray(pos + 8, pos + 8 + size));
    pos += size + 12;
    if (type === 'IEND') check(pos === png.length && size === 0);
  }
  const limit = height * (1 + 4 * width);
  check(inflateSync(Buffer.concat(chunks), { maxOutputLength: limit }).length === limit);
  const { data, channels } = decode(png, { checkCrc: true });
  check(channels === 4);
  let clear = 0;
  let solid = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) clear++;
    if (data[i] === 255) solid++;
  }
  check(clear && solid);
  // Technical silhouette score. A usable sticker needs both visible ink
  // and clear negative space, plus adequate resolution.
  return Math.min(1, width / 256, height / 256, 5 * Math.min(clear, solid) / (width * height));
}

export async function generateCandy(env: GeminiBindings, input: Generation, authorize: () => Promise<void>,
  send: Fetch = fetch) {
  const price = z.record(z.string(), z.int().positive()).parse(JSON.parse(env.GEMINI_PRICES ?? '{}'));
  const costMicros = price[input.model];
  check(env.GEMINI_API_KEY && Object.hasOwn(price, input.model) && costMicros && costMicros <= input.maxCostMicros);
  const start = Date.now();
  let httpStatus = 0;
  const sdk = new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
    httpOptions: {
      apiVersion: 'v1beta', retryOptions: { attempts: 1 }, timeout: 16000,
      extraBody: { generationConfig: { imageConfig: { background: 'transparent', outputMimeType: 'image/png' } } },
      async fetch(url, init) {
        await authorize();
        const response = await send(url, { ...init, redirect: 'error' });
        httpStatus = response.status;
        check(httpStatus === 200 && response.body);
        return new Response(await bounded(response.body, 6 * 1024 * 1024), { headers: { 'Content-Type': 'application/json' } });
      },
    },
  });
  const result = await sdk.models.generateContent({
    model: input.model,
    contents: input.canary ? 'A single blue paper star sticker on transparent background.' : input.prompt,
    config: { responseModalities: ['IMAGE'], candidateCount: 1 },
  });
  const parts = result.candidates?.[0]?.content?.parts;
  const image = parts?.[0]?.inlineData;
  check(httpStatus === 200 && result.candidates?.length === 1 && parts?.length === 1 &&
    image?.mimeType === 'image/png' && image.data);
  const png = Buffer.from(image.data, 'base64');
  const quality = alphaQuality(png);
  const sha256 = createHash('sha256').update(png).digest('hex');
  const { tenantId } = input;
  await authorize();
  await storeAsset(env, { tenantId, sha256, mime: 'image/png' }, png);
  const preview = await variant(env, tenantId, sha256, 'webp', 256);
  const bytes = await bounded(preview.body, 1024 * 1024);
  const codec = String.fromCharCode(...bytes.subarray(12, 16));
  // VP8X has an alpha feature bit. Lossless VP8L packs alpha after the dimensions.
  check((codec === 'VP8X' && ((bytes[20] ?? 0) & 16)) ||
    (codec === 'VP8L' && ((bytes[24] ?? 0) & 16)));
  await authorize();
  return { sha256, quality, httpStatus, transparent: true, latencyMs: Date.now() - start, costMicros };
}
