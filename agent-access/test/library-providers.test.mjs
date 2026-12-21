import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { encode } from 'fast-png';
import { stillJxl } from '../src/still-jxl.ts';
import { generateCandy } from '../src/gemini-enrichment.ts';
import { original, publish, serveAsset, signUpload, storeAsset, sweep, variant } from '../src/library-media.ts';
import { createLibraryProvider, recordConsent } from '../src/library-provider.ts';

const tenantId = crypto.randomUUID();
const auth = { tenantId, actorId: tenantId, connection: { id: crypto.randomUUID() }, scopes: [], expiresAtMs: null, revokedAtMs: null };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const png = (alpha = 0) => encode({
  width: 2, height: 1, channels: 4, depth: 8, data: Uint8Array.of(0,0,0,alpha,1,2,3,255),
});
const webp = Buffer.from('UklGRkIAAABXRUJQVlA4WAoAAAAQAAAAAQAAAAAAQUxQSAMAAAAAAP8AVlA4IBgAAAAwAQCdASoCAAEAAUAmJaQAA3AA/v0gUAA=','base64');

// The HTTP integration test exercises actual R2 in Wrangler/Miniflare.
// This double additionally allows time travel and faults between reads.
function setup() {
  const files = new Map();
  const MEDIA = {
    head: async key => files.get(key) ?? null,
    async get(key, options) {
      const file = files.get(key);
      if (!file) return null;
      if (options?.onlyIf && options.onlyIf.etagMatches !== file.etag) return file;
      return { ...file, body: new Response(file.bytes).body, arrayBuffer: () => new Response(file.bytes).arrayBuffer() };
    },
    async put(key, body, options = {}) {
      const bytes = await new Response(body).bytes();
      if (options.onlyIf?.get('If-None-Match') === '*' && files.has(key)) return null;
      if (options.sha256) assert.equal(hash(bytes), options.sha256);
      const file = { key, bytes, size: bytes.length, version: crypto.randomUUID(), etag: hash(bytes), ...options };
      files.set(key, file);
      return file;
    },
    async delete(keys) { for (const key of [keys].flat()) files.delete(key); },
    async list({ prefix }) { return { objects: [...files.values()].filter(f => f.key.startsWith(prefix)) }; },
  };
  const calls = [];
  const IMAGES = {
    input(stream) {
      return { transform(options) {
        return { async output({ format }) {
          calls.push({ format, options, source: Buffer.from(await new Response(stream).arrayBuffer()) });
          return { contentType: () => format, image: () => new Response(webp).body };
        } };
      } };
    },
  };
  return {
    MEDIA, IMAGES, calls, LIBRARY_ENABLED: 'true', AI_ENRICHMENT_ENABLED: 'true',
    R2_ACCOUNT_ID: '1'.repeat(32), R2_BUCKET_NAME: 'private', R2_ACCESS_KEY_ID: 'local', R2_SECRET_ACCESS_KEY: 'local',
  };
}

for (const [mime, size, accepted] of [
  ['image/png', 20_000_000, true],
  ['image/jpeg', 20_000_001, false],
  ['image/png', 33_554_432, false],
  ['audio/mp4', 20_000_001, true],
  ['audio/x-m4a', 33_554_432, true],
  ['audio/mp4', 33_554_433, false],
]) {
  test(`upload limits for ${mime} at ${size} bytes apply before signing and publication`, async () => {
    const env = setup();
    const intent = { tenantId, mime, size, sha256: hash('fixture'), uploadId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 300000).toISOString() };
    if (accepted) {
      assert.ok((await signUpload(env, intent)).put_url);
      // A valid size reaches staged-object verification.
      await assert.rejects(publish({ get: () => { throw Error('reading staging'); } }, intent), /reading staging/);
    } else {
      await assert.rejects(signUpload(env, intent), /Media unavailable/);
      const media = { get: () => assert.fail('oversized upload read from storage') };
      await assert.rejects(publish(media, intent, Date.now, env.IMAGES), /Media unavailable/);
      assert.equal(env.calls.length, 0);
    }
  });
}

test('variant rejects oversized legacy originals before calling Images', async t => {
  const env = setup();
  const input = t.mock.method(env.IMAGES, 'input');
  const bytes = png();
  const digest = hash(bytes);
  const file = await env.MEDIA.put(original(tenantId, digest), bytes, { httpMetadata: { contentType: 'image/png' } });
  // Simulate the size reported by R2 without allocating a large fixture.
  file.size = 20_000_001;
  await assert.rejects(variant(env, tenantId, digest, 'webp', 512), /Media unavailable/);
  assert.equal(input.mock.callCount(), 0);
  file.size = 20_000_000;
  await variant(env, tenantId, digest, 'webp', 512);
  assert.equal(input.mock.callCount(), 1);
});

test('private direct PUT binds bytes, expiry and tenant. Pinned publication is immutable and retryable', async () => {
  const env = setup();
  const media = env.MEDIA;
  const bytes = png();
  const sha256 = hash(bytes);
  const now = 1800000000000;
  const intent = { tenantId, sha256, uploadId: crypto.randomUUID(), size: bytes.length,
    expiresAt: new Date(now + 300000).toISOString(), mime: 'image/png' };
  const sign = async (changes = {}) => new URL((await signUpload(env, { ...intent, ...changes }, now)).put_url);
  const url = await sign();
  const key = url.pathname.slice('/private/'.length);
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  for (const changes of [{ tenantId: 'other' }, { sha256: hash('fake') }, { mime: 'image/jpeg' }, { size: 1 }])
    assert.notEqual((await sign(changes)).searchParams.get('X-Amz-Signature'), url.searchParams.get('X-Amz-Signature'));
  await assert.rejects(signUpload(env, intent, now + 300000));
  const finalize = (changes = {}) => publish(media, { ...intent, ...changes }, () => now);
  await assert.rejects(finalize());
  const put = body => media.put(key, body, { httpMetadata: { contentType: intent.mime }, onlyIf: new Headers({ 'If-None-Match': '*' }) });
  await put(png(1));
  await assert.rejects(finalize());
  await media.delete(key);
  await put(bytes);
  assert.equal(await put(png(2)), null);
  await assert.rejects(finalize({ tenantId: 'other' }));
  await assert.rejects(finalize({ size: 1 }));
  await assert.rejects(publish(media, intent, () => now + 300000));
  await Promise.all([finalize(), finalize()]);
  const path = original(tenantId, sha256);
  const version = (await media.head(path)).version;
  await finalize();
  assert.equal((await media.head(path)).version, version);
  await sweep(media, now + 360001);
  assert.equal(await media.head(key), null);
  assert.deepEqual(new Uint8Array(await (await media.get(path)).arrayBuffer()), bytes);
  assert.equal(await media.head(original('other', sha256)), null);
  const asset = { tenantId, sha256, mime: intent.mime };
  let allowed = true;
  const read = () => serveAsset(env, 'webp', async () => {
    if (!allowed) throw Error('revoked');
    return asset;
  });
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()), webp);
  assert.equal((await read()).headers.get('cache-control'), 'private, no-store');
  assert.equal(env.calls.length, 1);
  allowed = false;
  await assert.rejects(read());
  await assert.rejects(variant(env, tenantId, sha256, 'avif', 512));
});

test('AI uses bounded media, checks consent per dispatch and rejects malformed facts and incompatible spaces', async () => {
  const env = setup();
  const score = { recall: 0.8, lexical: 0.6 };
  const model = '@cf/google/embeddinggemma-2';
  const evidence = { k: 5, model, version: 'fixture', dimensions: 512, hr: score, en: score, code: score, visual: score };
  let calls = 0;
  const audio = Buffer.from('synthetic audio');
  const image = { tenantId, sha256: hash(png()), mime: 'image/png' };
  const voice = { tenantId, sha256: hash(audio), mime: 'audio/mp4' };
  await storeAsset(env, image, png());
  await storeAsset(env, voice, audio);
  env.AI = { async run(name, input) {
    calls++;
    if (name.includes('whisper')) {
      assert.equal(input.audio, audio.toString('base64'));
      return { transcription_info: { language: 'hr' }, text: 'čćžšđ' };
    }
    if (name === model) {
      assert.equal(input.image, webp.toString('base64'));
      return { data: [Array(512).fill(0.5)] };
    }
    if (input.image) {
      assert.equal(input.image, webp.toString('base64'));
      return { response: JSON.stringify({ palette: ['blue'], style: 'flat', composition: 'center' }) };
    }
    return { response: JSON.stringify([{ text: 'decision', turn_ids: ['invented'] }]) };
  } };
  const make = () => createLibraryProvider(env, auth);
  assert.equal(make().embedding, undefined);
  env.SEARCH_RECALL_CONFIG = JSON.stringify({ ...evidence, hr: { lexical: 0.9, recall: 0.8 } });
  assert.equal(make().embedding, undefined);
  env.SEARCH_RECALL_CONFIG = JSON.stringify(evidence);
  const p = make();
  await assert.rejects(p.transcribe(voice));
  assert.equal(calls, 0);
  await recordConsent(env, auth, true, false);
  assert.equal(await p.admin(auth), false);
  assert.deepEqual(await p.transcribe(voice), { language: 'hr', text: 'čćžšđ' });
  assert.equal((await p.visual(image)).style, 'flat');
  assert.equal((await p.embed({ image }, model)).length, 512);
  await assert.rejects(p.embed({ image }, '@cf/baai/bge-m3'));
  await assert.rejects(p.distill([{ id: 'real', role: 'user', text: 'choice' }]));
  env.AI.run = async () => ({ response: '{}', data: [[1]] });
  await assert.rejects(p.visual(image));
  await assert.rejects(p.embed({ text: 'test' }, model));
  env.AI.run = async () => {
    await env.MEDIA.put('control/disabled', '1');
    return { transcription_info: { language: 'hr' }, text: 'late' };
  };
  await assert.rejects(p.transcribe(voice));
  assert.equal(await p.consent(auth), false);
});

test('GenAI v1beta SDK uses one synthetic canary and validates HTTP, PNG alpha, budget and variant cache', async () => {
  const env = setup();
  const model = 'gemini-nano-banana-3';
  const input = { tenantId, model, prompt: 'private', canary: true, maxCostMicros: 7 };
  env.GEMINI_API_KEY = 'fixture';
  env.GEMINI_PRICES = JSON.stringify({ [model]: 7 });
  let calls = 0;
  const run = (data, status = 200, config = input) => generateCandy(env, config, async () => {}, async (url, init) => {
    calls++;
    assert.match(String(url), /v1beta\/models\/gemini-nano-banana-3:generateContent/);
    assert.ok(!init.body.includes(input.prompt));
    const { generationConfig } = JSON.parse(init.body);
    assert.equal(generationConfig.imageConfig.background, 'transparent');
    assert.equal(generationConfig.candidateCount, 1);
    const parts = [{ inlineData: { mimeType: 'image/png', data: Buffer.from(data).toString('base64') } }];
    return Response.json({ candidates: [{ content: { parts } }] }, { status });
  });
  await assert.rejects(run(png(), 200, { ...input, maxCostMicros: 6 }));
  assert.equal(calls, 0);
  const result = await run(png());
  assert.equal(result.sha256, hash(png()));
  assert.equal(result.costMicros, 7);
  assert.equal(env.calls.length, 1);
  assert.equal(calls, 1);
  await assert.rejects(run(png(255)));
  await assert.rejects(run(png(), 201));
  await assert.rejects(run(webp));
  assert.equal(calls, 4);
});

function box(type, ...fields) {
  const data = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...fields]);
  data.writeUInt32BE(data.length);
  return data;
}

test('M4A publication accepts an audio track and rejects video, truncated boxes and MIME spoofing', async () => {
  const env = setup();
  const p = createLibraryProvider(env, auth);
  const movie = kind => Buffer.concat([
    box('ftyp', Buffer.from('isom'), Buffer.alloc(4)),
    box('mdat', Buffer.alloc(64)),
    box('moov', box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(kind))))),
  ]);
  const submit = async (bytes, mime = 'audio/mp4') => {
    const intent = { tenantId, uploadId: crypto.randomUUID(), mime,
      expiresAt: new Date(Date.now() + 100000).toISOString(), sha256: hash(bytes), size: bytes.length };
    const path = new URL((await p.sign(intent)).put_url).pathname.slice('/private/'.length);
    await env.MEDIA.put(path, bytes, { httpMetadata: { contentType: intent.mime } });
    await p.finalize(intent);
  };
  await submit(movie('soun'));
  await submit(movie('soun'), 'audio/x-m4a');
  await assert.rejects(submit(movie('vide')));
  await assert.rejects(submit(movie('soun').subarray(0, -2)));
  await assert.rejects(submit(png()));
});

test('delivery checks the attachment after transform and keeps shared originals and sanitized SVG private', async () => {
  const env = setup();
  const asset = { tenantId, sha256: hash(png()), mime: 'image/png' };
  await storeAsset(env, asset, png());
  let checks = 0;
  await assert.rejects(serveAsset(env, 'webp', async () => {
    if (++checks > 1) throw Error('revoked');
    return asset;
  }));
  assert.equal(checks, 2);
  const second = await serveAsset(env, 'webp', async () => asset);
  assert.equal(second.status, 200);
  assert.equal(env.calls.length, 1);
  assert.ok(await env.MEDIA.head(original(tenantId, asset.sha256)));
  const svg = '<svg xmlns="http://www.w3.org/2000/svg">' + ' '.repeat(8192) + '</svg>';
  const sticker = { tenantId, sha256: hash(svg), mime: 'image/svg+xml' };
  await createLibraryProvider(env, auth).storeSvg(sticker, svg);
  const response = await serveAsset(env, 'candy', async () => sticker);
  assert.match(response.headers.get('Content-Security-Policy'), /sandbox/);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await response.text(), svg);
});

test('text fallback is isolated, consent is connection-specific and malformed provider output fails closed', async () => {
  const env = setup();
  const score = { recall: 0.9, lexical: 0.8 };
  const model = '@cf/baai/bge-m3';
  env.SEARCH_RECALL_CONFIG = JSON.stringify({ k: 5, model, version: 'fixture', dimensions: 1024,
    hr: score, en: score, code: score, visual: score });
  env.AI = { async run(name, input) {
    if (name === model) {
      assert.deepEqual(input, { text: ['glas'] });
      return { data: [Array(1024).fill(1)] };
    }
    return { response: JSON.stringify([{ text: 'idea', turn_ids: ['t'] }]) };
  } };
  const p = createLibraryProvider(env, auth);
  await recordConsent(env, auth, true, true);
  assert.ok(await p.admin(auth));
  assert.equal(await p.consent({ ...auth, connection: { id: 'other' } }), false);
  assert.equal((await p.embed({ text: 'glas' }, model)).length, 1024);
  await assert.rejects(p.embed({ image: {} }, model));
  const turns = [{ id: 't', role: 'user', text: 'synthetic' }];
  assert.deepEqual(await p.distill(turns), [{ text: 'idea', turn_ids: ['t'] }]);
  env.AI.run = async () => { throw Error('sensitive input'); };
  await assert.rejects(p.distill(turns), { message: 'Provider unavailable' });
  env.LIBRARY_ENABLED = 'false';
  assert.equal(p.enabled(), false);
  assert.equal(await p.consent(auth), false);
  assert.equal(await p.admin(auth), false);
});

// libjxl 0.7 JxlEncoderAddImageFrame: black RGB, then white for animations.
// The 1x1 raw and 8x8 boxed files exercise both SizeHeader encodings.
const rawStill = Buffer.from('ff0a0090010012880200b8005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812491aa0253318ceaa2401', 'hex');
const rawAnimation = Buffer.from('ff0a0010411300c809001250012800b8005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812491aa0253318ceaa2401001250210a00d0005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812eb30c6051886010060e64a86d1549200', 'hex');
const boxedStill = Buffer.from('0000000c4a584c200d0a870a00000014667479706a786c20000000006a786c20000000416a786c63ff0a41060012880200b8005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812491aa0253318ceaa2401', 'hex');
const boxedAnimation = Buffer.from('0000000c4a584c200d0a870a00000014667479706a786c20000000006a786c200000004a6a786c7000000000ff0a41044d002027001250012800b8005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812491aa0253318ceaa2401000000486a786c7080000001001250210a00d0005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812eb30c6051886010060e64a86d1549200', 'hex');

test('JPEG XL headers span stream chunks and ordered partial codestream boxes', () => {
  const split = Buffer.concat([boxedStill.subarray(0, 32),
    Buffer.from('0000000f6a786c7000000000', 'hex'), rawStill.subarray(0, 3),
    Buffer.from('000000436a786c7080000001', 'hex'), rawStill.subarray(3)]);
  function inspect(bytes) {
    const parser = stillJxl(bytes.length);
    for (const byte of bytes) parser.push(Uint8Array.of(byte));
    return parser.finish();
  }
  assert.equal(inspect(split), 1);
  assert.equal(inspect(boxedStill), 64);
  assert.equal(inspect(rawStill), 1);
  assert.throws(() => inspect(split.subarray(0, 47)));
  split[58] = 2;
  assert.throws(() => inspect(split));
  const unknown = Buffer.from(boxedStill);
  unknown.write('junk', 36);
  for (const bytes of [unknown, rawAnimation, boxedAnimation]) assert.throws(() => inspect(bytes));
});

test('JPEG XL publication requires a decodable still and preserves the exact original', async () => {
  const env = setup();
  const mime = 'image/jxl';
  const now = 1800000000000;
  const finalize = async bytes => {
    const intent = { tenantId, sha256: hash(bytes), uploadId: crypto.randomUUID(), size: bytes.length,
      expiresAt: new Date(now + 300000).toISOString(), mime };
    const key = new URL((await signUpload(env, intent, now)).put_url).pathname.slice('/private/'.length);
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: mime } });
    await publish(env.MEDIA, intent, () => now, env.IMAGES);
  };
  env.IMAGES.info = async stream => {
    const side = (await new Response(stream).bytes())[0] === 0xff ? 1 : 8;
    return { format: mime, width: side, height: side };
  };
  for (const bytes of [rawAnimation, boxedAnimation, png(), rawStill.subarray(0, 5),
    boxedStill.subarray(0, -1), boxedStill.subarray(0, 32), Buffer.concat([boxedStill, boxedStill.subarray(32)]),
    Buffer.concat([boxedStill.subarray(0, 40), Buffer.alloc(boxedStill.length - 40)]),
    Buffer.concat([rawStill.subarray(0, 2), Buffer.alloc(50, 255)])]) {
    await assert.rejects(finalize(bytes), bytes.toString('hex'));
    assert.equal(await env.MEDIA.head(original(tenantId, hash(bytes))), null);
  }
  assert.equal(env.calls.length, 0);
  for (const bytes of [rawStill, boxedStill]) {
    await finalize(bytes);
    const resolve = async () => ({ tenantId, sha256: hash(bytes), mime });
    const response = await serveAsset(env, 'original', resolve);
    assert.equal(response.headers.get('Content-Type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.deepEqual(Buffer.from(await (await serveAsset(env, 'webp', resolve)).arrayBuffer()), webp);
    assert.deepEqual(env.calls.at(-1).source, bytes);
  }
  env.IMAGES.input = () => { throw Error('decode failed'); };
  const truncated = rawStill.subarray(0, 32);
  await assert.rejects(finalize(truncated), /decode failed/);
  assert.equal(await env.MEDIA.head(original(tenantId, hash(truncated))), null);
});
