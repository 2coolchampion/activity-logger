import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { createServer as httpServer, type IncomingMessage } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { openKolkoStore, StoreError, type KolkoStore } from './store.ts';

export interface ServerOptions {
  dataDir?: string;
  store?: KolkoStore;
  staticDir?: string;
  maxBlobBytes?: number;
}

async function body(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new StoreError(413, 'too_large', 'Request too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const data = await body(req, 2 * 1024 * 1024);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new StoreError(400, 'invalid_json', 'Expected a JSON object');
}

function decode(value: string) {
  try { return decodeURIComponent(value); }
  catch { throw new StoreError(400, 'invalid_encoding', 'Invalid percent encoding'); }
}

const types: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain', '.map': 'application/json',
};

function staticFile(dir: string, path: string) {
  if (!existsSync(dir)) return;
  const root = realpathSync(dir);
  const inside = (file: string) => file === root || file.startsWith(root + sep);
  let file = resolve(root, '.' + path);
  if (!inside(file)) return;
  if (!extname(path) && !statSync(file, { throwIfNoEntry: false })?.isFile()) file = resolve(root, 'index.html');
  if (!existsSync(file) || !inside(realpathSync(file))) return;
  const stat = statSync(file);
  if (stat.isFile()) return { file, size: stat.size, mime: types[extname(file).toLowerCase()] ?? 'application/octet-stream' };
}

function disposition(name: string, mime: string) {
  const inline = /^(image\/(png|jpeg|webp|gif)|audio\/.+|video\/.+|application\/pdf|text\/plain)$/.test(mime);
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function createServer(options: ServerOptions = {}) {
  const store = options.store ?? openKolkoStore(options.dataDir ?? process.env.KOLKO_DATA_DIR ?? './.kolko-data');
  const server = httpServer(async (req, res) => {
    function json(value: unknown, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    }

    function stream(file: string, mime: string, size: number) {
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': size, 'X-Content-Type-Options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      const source = createReadStream(file);
      res.on('close', () => source.destroy());
      source.on('error', () => res.destroy()).pipe(res);
    }

    try {
      const { method, url = '/' } = req;
      const path = url.split('?', 1)[0]!;
      const query = new URLSearchParams(url.slice(path.length + 1));
      const parts = path.split('/').map(decode);
      const decoded = parts.join('/');
      if (!path.startsWith('/') || parts.includes('..') || /[\0\\]/.test(decoded)) {
        return json({ error: 'Invalid path' }, 400);
      }
      const [, prefix, resource, id, action, extra] = parts;
      if (prefix !== 'api' && !decoded.startsWith('/api/')) {
        if (options.staticDir && (method === 'GET' || method === 'HEAD')) {
          const asset = staticFile(options.staticDir, decoded);
          if (asset) return stream(asset.file, asset.mime, asset.size);
        }
      } else if (extra === undefined) {
        if (resource === 'health' && id === undefined && method === 'GET') return json({ ok: true });
        if (resource === 'entities' && id === undefined) {
          if (method === 'GET') return json({ entities: store.listEntities({
            recent: query.get('recent') === '1', roots: query.get('roots') === '1',
            q: query.get('q') ?? '', limit: query.has('limit') ? Number(query.get('limit')) : undefined,
          }) });
          if (method === 'POST') return json(store.createEntity(await readJson(req)), 201);
        }
        if (resource === 'entities' && id) {
          if (action === undefined) {
            if (method === 'GET') {
              const item = store.getEntity(id);
              if (item) return json(item);
            }
            if (method === 'PATCH') return json(store.updateEntity(id, await readJson(req)));
            if (method === 'DELETE') {
              store.deleteEntity(id);
              return json({ deleted: true, id });
            }
          }
          if (action === 'text' && method === 'PUT') {
            const input = await readJson<{ plain_text: string; expected_revision?: number }>(req);
            return json(store.updateEntityText(id, input.plain_text, input));
          }
          if (action === 'children' && method === 'GET') return json({ edges: store.getChildren(id) });
          if (action === 'backlinks' && method === 'GET') return json({ edges: store.getBacklinks(id) });
          if (action === 'blob') {
            if (method === 'DELETE') return json(store.deleteBlob(id));
            if (method === 'POST') {
              const data = await body(req, options.maxBlobBytes ?? 25 * 1024 * 1024);
              const header = req.headers['x-blob-name'];
              let name = query.get('name') ?? '';
              if (typeof header === 'string') {
                try { name = decodeURIComponent(header); }
                catch { name = header; }
              }
              return json(store.attachBlob(id, { data, name, mime: req.headers['content-type'] ?? '' }));
            }
          }
        }
        if (resource === 'edges' && action === undefined) {
          if (method === 'POST' && id === undefined) return json(store.createEdge(await readJson(req)), 201);
          if (method === 'DELETE' && id) {
            store.deleteEdge(id);
            return json({ deleted: true, id });
          }
        }
        if (resource === 'blobs' && id && action === undefined && (method === 'GET' || method === 'HEAD')) {
          const { path, blob } = store.getBlob(id);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Disposition', disposition(blob.name, blob.mime));
          return stream(path, blob.mime, blob.size);
        }
      }
      json({ error: 'Not found' }, 404);
    } catch (error) {
      if (error instanceof StoreError) return json({ error: error.message, code: error.code }, error.status);
      json({ error: 'Internal server error' }, 500);
    }
  });

  async function close() {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (!options.store) store.close();
  }
  return { server, store, close };
}
