// Local test entry only. Replace S3 transport and paid services while using
// the real private Miniflare R2, graph store, OAuth and tenant sync DO.
import worker from '../src/index';
export { TenantSyncDurableObject, TextStreamDurableObject, UiPresenceDurableObject } from '../src/index';

const IMAGES = {
  async info(stream) {
    await stream.cancel();
    return { format: 'image/png', width: 1, height: 1 };
  },
  input(stream) {
    return { transform() {
      return { async output() {
        await stream.cancel();
        const bytes = Uint8Array.from(atob('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'), c => c.charCodeAt(0));
        return { contentType: () => 'image/webp', image: () => new Response(bytes).body };
      } };
    } };
  },
};
const AI = {
  async run(model, input) {
    if (model.includes('whisper') && input.audio)
      return { text: 'synthetic glas', transcription_info: { language: 'hr' } };
    if (input.image)
      return { response: JSON.stringify({ palette: ['blue'], style: 'paper', composition: 'center' }) };
    throw Error('Unsupported fixture model');
  },
};

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/private-fixture/staging/') && request.method === 'PUT') {
      if (request.headers.get('If-None-Match') !== '*') return new Response(null, { status: 400 });
      const result = await env.MEDIA.put(pathname.slice('/private-fixture/'.length), request.body, {
        onlyIf: new Headers({ 'If-None-Match': '*' }), httpMetadata: { contentType: request.headers.get('Content-Type') },
      });
      return new Response(null, { status: result ? 200 : 412 });
    }
    return worker.fetch(request, { ...env, IMAGES, AI }, ctx);
  },
};
