import { MAX_IMAGE_UPLOAD_BYTES, validUploadSize, type UploadIntent, type PrivateAsset, type MediaVariant } from '@activity-logger/core';
import { createHash } from 'node:crypto';
import { AwsV4Signer } from 'aws4fetch';
import { stillJxl } from './still-jxl.ts';

export type MediaBindings = {
  MEDIA?: R2Bucket;
  IMAGES?: ImagesBinding;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
};

function requireMedia(condition: unknown): asserts condition {
  if (!condition) throw new Error('Media unavailable');
}

export function bucket(env: MediaBindings) {
  requireMedia(env.MEDIA);
  return env.MEDIA;
}

function partition(tenant: string) {
  return createHash('sha256').update(tenant).digest('hex');
}

function staging(intent: UploadIntent) {
  requireMedia(/^[a-f0-9]{64}$/.test(intent.sha256));
  return ['staging', Date.parse(intent.expiresAt), partition(intent.tenantId), partition(intent.uploadId), intent.sha256].join('/');
}

// Expiry sorts first. Bound each sweep, including during bursts of retries.
// The bucket lifecycle rule also collects abandoned uploads during idle periods.
export async function sweep(media: R2Bucket, now = Date.now()) {
  const { objects } = await media.list({ prefix: 'staging/', limit: 32 });
  const expired = objects.filter(object => Number(object.key.split('/')[1]) < now - 60000);
  if (expired.length) await media.delete(expired.map(object => object.key));
}

export function original(tenant: string, digest: string) {
  requireMedia(/^[a-f0-9]{64}$/.test(digest));
  return 'original/' + partition(tenant) + '/' + digest;
}

export async function signUpload(env: MediaBindings, intent: UploadIntent, now = Date.now()) {
  requireMedia(validUploadSize(intent.mime, intent.size));
  const { R2_ACCOUNT_ID: account, R2_BUCKET_NAME: name, R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  requireMedia(account && /^[a-f0-9]{32}$/.test(account) && name && /^[a-z0-9-]+$/.test(name)
    && accessKeyId && secretAccessKey);
  const seconds = Math.min(300, Math.floor((Date.parse(intent.expiresAt) - now) / 1000));
  requireMedia(seconds > 0);
  const signer = new AwsV4Signer({
    method: 'PUT', region: 'auto', service: 's3', signQuery: true, allHeaders: true,
    accessKeyId, secretAccessKey,
    datetime: new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, ''),
    url: `https://${account}.r2.cloudflarestorage.com/${name}/${staging(intent)}?X-Amz-Expires=${seconds}`,
    headers: { 'Content-Type': intent.mime, 'Content-Length': String(intent.size), 'If-None-Match': '*' },
  });
  return {
    put_url: (await signer.sign()).url.href,
    // The browser sets the signed Content-Length from the Blob.
    headers: { 'Content-Type': intent.mime, 'If-None-Match': '*' },
  };
}

// Both accepted M4A labels describe the same container. Never let the MIME
// chosen by another attachment reveal an otherwise invisible dedup hit.
function storedMime(mime: string) {
  return mime === 'audio/x-m4a' ? 'audio/mp4' : mime;
}

function matchesType(bytes: Uint8Array, mime: string) {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length < 16) return false;
  switch (mime) {
    case 'image/png':
      return text(0, 8) === '\x89PNG\r\n\x1a\n' && text(12, 16) === 'IHDR';
    case 'image/jpeg':
      return text(0, 3) === '\xff\xd8\xff';
    case 'image/webp':
      return text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP' &&
        ['VP8 ', 'VP8X', 'VP8L'].includes(text(12, 16));
    case 'image/avif':
      return text(4, 12) === 'ftypavif';
    case 'audio/mp4':
    case 'audio/x-m4a':
      return text(4, 8) === 'ftyp' && ['M4A ', 'isom', 'mp42', 'mp41'].includes(text(8, 12));
    default:
      return false;
  }
}

// Walk standard 32-bit ISO BMFF boxes without retaining mdat or moov.
// A generic MP4 brand alone cannot distinguish a voice memo from video.
function audioTrack(size: number) {
  const path = [{ type: 'root', end: size }];
  const header = new Uint8Array(20);
  const view = new DataView(header.buffer);
  let offset = 0;
  let have = 0;
  let skip = 0;
  let handler = false;
  let audio = false;
  let payload = false;
  let boxes = 0;
  return {
    push(chunk: Uint8Array) {
      let pos = 0;
      while (pos < chunk.length) {
        if (skip > 0) {
          const advance = Math.min(skip, chunk.length - pos);
          skip -= advance;
          pos += advance;
          offset += advance;
          continue;
        }
        const needed = handler ? 20 : 8;
        const n = Math.min(needed - have, chunk.length - pos);
        header.set(chunk.subarray(pos, pos + n), have);
        have += n;
        pos += n;
        if (have < needed) break;
        while (path.at(-1)?.end === offset) path.pop();
        const parent = path.at(-1);
        const length = view.getUint32(0);
        const type = String.fromCharCode(...header.subarray(4, 8));
        requireMedia(parent && offset + length <= parent.end && length >= needed);
        if (type === 'hdlr' && parent.type === 'mdia' && !handler) {
          handler = true;
          continue;
        }
        if (handler) {
          requireMedia(String.fromCharCode(...header.subarray(16, 20)) === 'soun');
          audio = true;
        }
        requireMedia(++boxes <= 4096);
        if (parent.type === 'root' && type === 'mdat' && length > 8) payload = true;
        if ((parent.type === 'root' && type === 'moov') ||
            (parent.type === 'moov' && type === 'trak') ||
            (parent.type === 'trak' && type === 'mdia')) {
          path.push({ type, end: offset + length });
        } else skip = length - needed;
        offset += needed;
        have = 0;
        handler = false;
      }
    },
    valid: () => audio && payload && offset === size && !have && !skip,
  };
}

// Hash even on a dedup hit. Pin the second read and require R2 to validate the
// checksum during publication too. Keep staging until expiry for crash recovery.
export async function publish(media: R2Bucket, intent: UploadIntent, now = Date.now, images?: ImagesBinding) {
  requireMedia(validUploadSize(intent.mime, intent.size));
  requireMedia(now() < Date.parse(intent.expiresAt));
  const key = staging(intent);
  const file = await media.get(key);
  requireMedia(file && file.size === intent.size && file.httpMetadata?.contentType === intent.mime);
  const hash = createHash('sha256');
  const track = intent.mime.startsWith('audio/') ? audioTrack(intent.size) : undefined;
  const jxl = intent.mime === 'image/jxl' ? stillJxl(intent.size) : undefined;
  const prefix = new Uint8Array(32);
  let count = 0;
  const reader = file.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (count < prefix.length) prefix.set(value.subarray(0, prefix.length - count), count);
    count += value.byteLength;
    requireMedia(count <= intent.size);
    track?.push(value);
    jxl?.push(value);
    hash.update(value);
  }
  requireMedia(count === intent.size && (jxl || matchesType(prefix.subarray(0, count), intent.mime))
    && hash.digest('hex') === intent.sha256 && now() < Date.parse(intent.expiresAt));
  const pixels = jxl?.finish();
  if (jxl) requireMedia(images);
  if (track) requireMedia(track.valid());
  else if (images) {
    const inspect = await media.get(key, { onlyIf: { etagMatches: file.etag } });
    requireMedia(inspect && 'body' in inspect && inspect.version === file.version);
    const info = await images.info(inspect.body);
    requireMedia('width' in info && info.format === intent.mime && info.width > 0 && info.height > 0 &&
      info.width * info.height <= 40000000);
    if (pixels !== undefined) requireMedia(info.width * info.height === pixels);
  }
  // Metadata alone can describe a truncated codestream. Require a real
  // decode before attaching JXL, including support for the default preview.
  if (jxl && images) {
    const probe = await media.get(key, { onlyIf: { etagMatches: file.etag } });
    requireMedia(probe && 'body' in probe && probe.version === file.version);
    await render(images, probe.body, 'image/webp', 1);
  }
  const pinned = await media.get(key, { onlyIf: { etagMatches: file.etag } });
  requireMedia(pinned && 'body' in pinned && pinned.version === file.version);
  requireMedia(now() < Date.parse(intent.expiresAt));
  const target = original(intent.tenantId, intent.sha256);
  const saved = await media.put(target, pinned.body, {
    sha256: intent.sha256, onlyIf: new Headers({ 'If-None-Match': '*' }),
    customMetadata: { publisher: intent.uploadId },
    httpMetadata: { contentType: storedMime(intent.mime) },
  }) ?? await media.head(target);
  requireMedia(saved?.size === count && saved.httpMetadata?.contentType === storedMime(intent.mime));
}

export async function bounded(stream: ReadableStream<Uint8Array>, max: number) {
  const reader = stream.getReader();
  const buffer = new Uint8Array(max);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return buffer.subarray(0, size);
    if (size + value.byteLength > max) {
      await reader.cancel();
      throw new Error('Media too large');
    }
    buffer.set(value, size);
    size += value.byteLength;
  }
}

async function render(images: ImagesBinding, body: ReadableStream<Uint8Array>,
  mime: 'image/webp' | 'image/avif', width: number) {
  const output = await images.input(body)
    .transform({ width, height: width, fit: 'scale-down' })
    .output({ format: mime, quality: 78 });
  requireMedia(output.contentType() === mime);
  const bytes = await bounded(output.image(), 1024 * 1024);
  requireMedia(matchesType(bytes, mime));
  return bytes;
}

export async function variant(env: MediaBindings, tenant: string, digest: string,
  format: 'webp' | 'avif', width: number) {
  const media = bucket(env);
  const key = `variant/v1/${partition(tenant)}/${digest}/${width}.${format}`;
  const source = original(tenant, digest);
  const cached = await media.get(key);
  if (cached) return cached;
  requireMedia(env.IMAGES);
  const file = await media.get(source);
  requireMedia(file && file.size <= MAX_IMAGE_UPLOAD_BYTES);
  requireMedia(file.httpMetadata?.contentType?.startsWith('image/'));
  const mime = `image/${format}` as const;
  const bytes = await render(env.IMAGES, file.body, mime, width);
  await media.put(key, bytes, { onlyIf: new Headers({ 'If-None-Match': '*' }), httpMetadata: { contentType: mime } });
  const result = await media.get(key);
  requireMedia(result);
  return result;
}

export async function storeAsset(env: MediaBindings, asset: PrivateAsset, bytes: string | Uint8Array) {
  await bucket(env).put(original(asset.tenantId, asset.sha256), bytes, {
    onlyIf: new Headers({ 'If-None-Match': '*' }), sha256: asset.sha256, httpMetadata: { contentType: asset.mime },
  });
}

function transform(mime: string, kind: MediaVariant) {
  if (kind === 'original' || mime === 'image/svg+xml') return;
  requireMedia(mime.startsWith('image/'));
  return kind === 'avif' ? 'avif' : 'webp';
}

export async function locate(asset: PrivateAsset & {entityId: string; variant: MediaVariant}, streamer: boolean) {
  const format = transform(asset.mime, asset.variant);
  return {
    url: '/v2/media/' + asset.entityId + '/' + asset.variant + (streamer ? '?streamer_mode=1' : ''),
    mime: format ? 'image/' + format : asset.mime,
  };
}

export async function serveAsset(env: MediaBindings, kind: MediaVariant, resolve: () => Promise<PrivateAsset>) {
  const asset = await resolve();
  const format = transform(asset.mime, kind);
  const file = format
    ? await variant(env, asset.tenantId, asset.sha256, format, kind === 'candy' ? 256 : 1024)
    : await bucket(env).get(original(asset.tenantId, asset.sha256));
  const mime = format ? 'image/' + format : asset.mime;
  requireMedia(file && file.httpMetadata?.contentType === storedMime(mime));
  const current = await resolve();
  requireMedia(current.tenantId === asset.tenantId && current.sha256 === asset.sha256 && current.mime === asset.mime);
  return new Response(file.body, { headers: {
    'Content-Type': mime, 'Content-Length': String(file.size),
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'private, no-store',
  } });
}
