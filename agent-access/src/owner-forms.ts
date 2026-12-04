import { encoder } from './owner-auth';

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export function ownerPage(title: string, contents: string, status = 200) {
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Activity Logger</title>
<main><h1>${title}</h1>${contents}</main>
</html>`, { status, headers });
}

export async function readOwnerForm(request: Request, url: URL, page: (contents: string, status: number) => Response) {
  if (request.method !== 'POST') return page('<p>Method unavailable.</p>', 405);
  if (request.headers.get('Origin') !== url.origin) return page('<p>Return to the owner page and try again.</p>', 403);
  if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
    return page('<p>Expected a review form.</p>', 415);
  }
  const reader = request.body?.getReader();
  if (!reader) return page('<p>Expected a review form.</p>', 400);
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new URLSearchParams(body + decoder.decode());
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        return page('<p>Form is too large.</p>', 413);
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function ownerProof(code: string, message: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}
