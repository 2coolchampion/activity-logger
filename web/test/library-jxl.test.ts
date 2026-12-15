import { afterEach, expect, it, vi } from 'vitest';
import { previewUrl } from '../src/library/Media';
import { upload } from '../src/library/upload';
import { createWebActions } from '../src/v2-actions';

const entity = crypto.randomUUID();
const signal = new AbortController().signal;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['', 'application/octet-stream', 'image/jxl'])('stages JPEG XL with browser type "%s" unchanged', async type => {
  const bytes = Buffer.from('ff0a0090010012880200b8005de5120000152aa38c1bbc9cebf9f24387c5b48deb0c6db56d6149a2c838364927704812491aa0253318ceaa2401', 'hex');
  const file = new File([bytes], 'photo.JXL', { type });
  const api = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    upload_id: crypto.randomUUID(), headers: { 'Content-Type': 'image/jxl' },
    put_url: 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/stage',
    expires_at: new Date(Date.now() + 60000).toISOString(),
  })).mockResolvedValueOnce(Response.json({ entity_id: entity, revision: 1, status: 'pending' }));
  const put = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal('fetch', put);
  const run = upload(file, { source_id: 'photo', source_version: 'one', captured_at: new Date().toISOString(), base_revision: 0 });
  await run(createWebActions({ baseUrl: 'https://local.invalid', fetch: api }), signal);
  expect(JSON.parse(String(api.mock.calls[0][1]?.body))).toMatchObject({ mime: 'image/jxl', size: bytes.length });
  expect(put.mock.calls[0][1]?.body).toBe(file);
});

function browser(supported: string, deny = false) {
  vi.stubGlobal('location', { origin: 'https://local.invalid' });
  vi.stubGlobal('Image', class {
    src = '';
    async decode() { if (this.src !== supported) throw Error('Unsupported'); }
  });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => (blob as Blob).type);
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const reads: string[] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    if (init?.body) {
      const { variant } = JSON.parse(String(init.body));
      reads.push(variant);
      return Response.json({ url: '/v2/media/' + entity + '/' + variant,
        mime: variant === 'original' ? 'image/jxl' : 'image/' + variant });
    }
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    const variant = String(url).split('/').at(-1);
    if (deny && variant === 'webp') return new Response(null, { status: 403 });
    return new Response('bytes', { headers: { 'Content-Type': variant === 'original' ? 'image/jxl' : 'image/' + variant } });
  }));
  return { reads, revoke };
}

it.each(['image/jxl', 'image/webp', 'image/avif'])('uses the first decodable private variant through %s', async supported => {
  const { reads, revoke } = browser(supported);
  await expect(previewUrl(entity, 'original', signal, vi.fn())).resolves.toBe(supported);
  const index = ['image/jxl', 'image/webp', 'image/avif'].indexOf(supported);
  expect(reads).toEqual(['original', 'webp', 'avif'].slice(0, index + 1));
  expect(revoke.mock.calls.flat()).toEqual(['image/jxl', 'image/webp'].slice(0, index));
});

it('stops immediately when access is revoked during fallback', async () => {
  const { reads } = browser('image/avif', true);
  const refresh = vi.fn();
  await expect(previewUrl(entity, 'original', signal, refresh)).rejects.toThrow('Unavailable');
  expect(refresh).toHaveBeenCalledOnce();
  expect(reads).toEqual(['original', 'webp']);
});
