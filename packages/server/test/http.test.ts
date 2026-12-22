import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createServer } from '../src/http.ts';

let dir: string, app: ReturnType<typeof createServer>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kolko-http-'));
  app = createServer({ dataDir: join(dir, 'data'), staticDir: join(dir, 'public'), maxBlobBytes: 16 });
  app.server.listen(0, '127.0.0.1');
  try { await once(app.server, 'listening'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true });
});

async function send(path: string, method = 'GET', body?: string | Buffer, headers?: Record<string, string>) {
  const address = app.server.address();
  // Sandboxes that forbid listen() still exercise both sides of Node's HTTP protocol.
  const connection = address && typeof address !== 'string' ? { host: '127.0.0.1', port: address.port } : {
    createConnection() {
      const [client, server] = duplexPair();
      app.server.emit('connection', server);
      return client;
    },
  };
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    request({ ...connection, path, method, headers }, resolve).on('error', reject).end(body);
  });
  return { status: res.statusCode, headers: res.headers, data: await buffer(res) };
}

async function api(path: string, method = 'GET', body?: unknown, status = 200) {
  const response = await send('/api' + path, method, JSON.stringify(body));
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toContain('application/json');
  return JSON.parse(response.data.toString());
}

test('round-trips edits and relationships through the API', async () => {
  expect(await api('/health')).toEqual({ ok: true });
  const a = await api('/entities', 'POST', { title: 'Graph' }, 201);
  const b = await api('/entities', 'POST', { title: 'Code' }, 201);
  const path = '/entities/' + a.id;
  const root = await api(path, 'PATCH', { opened: true, is_root: true });
  expect(await api('/entities?recent=1&roots=1&q=gra&limit=1')).toEqual({ entities: [root] });
  const edge = await api('/edges', 'POST', { source_id: a.id, target_id: b.id }, 201);
  expect(await api(path + '/children')).toMatchObject({ edges: [{ entity: b, edge_id: edge.id }] });
  expect(await api('/entities/' + b.id + '/backlinks')).toMatchObject({ edges: [{ entity: root }] });
  const edit = { plain_text: 'hello!', expected_revision: 0 };
  expect(await api(path + '/text', 'PUT', edit)).toMatchObject({ plain_text: 'hello!', revision: 1 });
  await api(path + '/text', 'PUT', edit, 409);
  expect(await api(path)).toMatchObject({ revision: 1, children: [{ entity: b }] });
  expect(await api('/edges/' + edge.id, 'DELETE')).toEqual({ deleted: true, id: edge.id });
  expect(await api(path, 'DELETE')).toEqual({ deleted: true, id: a.id });
  await api(path, 'GET', undefined, 404);
  await api(path, 'PATCH', {}, 404);
  await api(path, 'DELETE', undefined, 404);
});

test('rejects invalid metadata, malformed and oversized JSON', async () => {
  const entity = app.store.createEntity({ title: 'good' });
  for (const patch of [{ title: 2 }, { traits: null }, { traits: [] }, { traits: 'ts' }, { is_root: 1 }]) {
    await api('/entities', 'POST', { title: 'x', ...patch }, 400);
    await api('/entities/' + entity.id, 'PATCH', patch, 400);
  }
  expect(app.store.listEntities()).toEqual([entity]);
  expect((await send('/api/entities', 'POST', '{')).status).toBe(400);
  await api('/entities', 'POST', { title: 'a'.repeat(2 ** 21) }, 413);
});

test('binary uploads, safe dispositions and file lifetimes', async () => {
  const { id } = app.store.createEntity({ title: 'Image' });
  const path = '/api/entities/' + id;
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
  let previous = '';
  for (const mime of ['image/png', 'image/svg+xml', 'text/html']) {
    const upload = await send(path + '/blob', 'POST', bytes, {
      'X-Blob-Name': encodeURIComponent('../café"\r\n.png'), 'Content-Type': mime.toUpperCase() + '; charset=utf-8',
    });
    expect(upload.status).toBe(200);
    expect(existsSync(previous)).toBe(false);
    const { blob } = JSON.parse(upload.data.toString());
    expect(blob).toMatchObject({ name: 'café".png', mime, size: bytes.length });
    previous = app.store.getBlob(blob.id).path;
    const read = await send('/api/blobs/' + blob.id);
    expect(read.data).toEqual(bytes);
    expect(read.headers).toMatchObject({
      'content-type': mime, 'content-length': String(bytes.length),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    const disposition = read.headers['content-disposition'];
    expect(disposition).toMatch(mime === 'image/png' ? /^inline;/ : /^attachment;/);
    expect(disposition).toContain("filename*=UTF-8''caf%C3%A9%22.png");
  }
  expect((await send(path + '/blob', 'POST', Buffer.alloc(17))).status).toBe(413);
  expect(existsSync(previous)).toBe(true);
  for (const bad of ['not-a-uuid', '..%2Fkolko.db', '%ZZ']) await api('/blobs/' + bad, 'GET', undefined, 400);
  expect(await api('/entities/' + id + '/blob', 'DELETE')).toEqual({ entity_id: id, blob: null });
  expect(existsSync(previous)).toBe(false);
  const raw = await send(path + '/blob', 'POST', bytes, { 'X-Blob-Name': '100% done.png' });
  expect(JSON.parse(raw.data.toString())).toMatchObject({ blob: { name: '100% done.png' } });
  const upload = await send(path + '/blob?name=example.txt', 'POST', 'hello');
  const { blob } = JSON.parse(upload.data.toString());
  expect(blob.name).toBe('example.txt');
  const head = await send('/api/blobs/' + blob.id, 'HEAD');
  expect(head).toMatchObject({ status: 200, headers: { 'content-length': '5' } });
  expect(head.data.length).toBe(0);
  const file = app.store.getBlob(blob.id).path;
  await api('/entities/' + id, 'DELETE');
  expect(existsSync(file)).toBe(false);
  await api('/blobs/' + blob.id, 'GET', undefined, 404);
});

test('static files and SPA fallback stay inside the web root and away from API routes', async () => {
  const root = join(dir, 'public');
  expect((await send('/')).status).toBe(404);
  mkdirSync(root);
  writeFileSync(join(root, 'index.html'), 'home');
  writeFileSync(join(root, 'app.js'), 'code');
  symlinkSync(join(dir, 'data'), join(root, 'outside'));
  expect((await send('/app.js')).data.toString()).toBe('code');
  const head = await send('/app.js', 'HEAD');
  expect(head.headers['content-type']).toContain('javascript');
  expect(head.data.length).toBe(0);
  for (const path of ['/', '/graph/one']) expect((await send(path)).data.toString()).toBe('home');
  for (const path of ['/missing.css', '/outside/kolko.db', '/%2e%2e/data/kolko.db', '/../data/kolko.db']) {
    expect([400, 403, 404]).toContain((await send(path)).status);
  }
  expect((await send('/bad%zz')).status).toBe(400);
  for (const path of ['', '/unknown', '/entities/a/b/c']) {
    expect(await api(path, 'GET', undefined, 404)).toEqual({ error: 'Not found' });
  }
});

test('KOLKO_DATA_DIR isolates stores, and server close respects ownership', async () => {
  const open = (subdir: string) => {
    vi.stubEnv('KOLKO_DATA_DIR', join(dir, subdir));
    return createServer();
  };
  const a = open('a'), b = open('b');
  vi.unstubAllEnvs();
  try {
    a.store.createEntity({ title: 'private' });
    await createServer({ store: a.store }).close();
    expect(a.store.listEntities()).toHaveLength(1);
    expect(b.store.listEntities()).toEqual([]);
  } finally {
    await a.close();
    await b.close();
  }
  expect(() => a.store.listEntities()).toThrow();
});
