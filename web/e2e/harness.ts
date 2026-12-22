import { once } from 'node:events';
import { readFile } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

const types: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};

export async function serveDist() {
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname;
    const file = path === '/' ? 'index.html' : path;
    readFile(join(import.meta.dirname, '../dist', file), (error, data) => {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(data);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP port');
  return { server, url: 'http://127.0.0.1:' + address.port };
}
