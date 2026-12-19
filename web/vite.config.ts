import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export const publicAssets = [
  '/manifest.webmanifest', '/favicon.ico',
  '/icons/favicon-16.png', '/icons/favicon-32.png', '/icons/favicon-48.png',
  '/icons/apple-touch-icon-180.png', '/icons/app-192.png', '/icons/app-512.png',
  '/icons/app-maskable-192.png', '/icons/app-maskable-512.png',
  '/fonts/Inter-Variable.woff2', '/fonts/Inter-Variable-Ext.woff2',
];

export function shellVersion(assets: string[], read = (path: string) => readFileSync(new URL(path, import.meta.url))) {
  if (new Set(assets).size !== assets.length) throw Error('Duplicate precache path');
  const hash = createHash('sha256').update(JSON.stringify(assets));
  for (const path of ['index.html', 'graph-shell.js', ...publicAssets.map(name => 'public' + name)])
    hash.update(createHash('sha256').update(read(path)).digest());
  return hash.digest('hex').slice(0, 16);
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'graph-offline-shell',
      generateBundle(_, bundle) {
        const shell = '/';
        const assets = [
          ...publicAssets,
          ...Object.keys(bundle)
            .filter(name => /^assets\/[^?#]+\.(js|css)$/.test(name)).sort()
            .map(name => '/' + name),
        ];
        const source =
          'self.GRAPH_SHELL=' + JSON.stringify(shell) +
          ';self.GRAPH_ASSETS=' +
          JSON.stringify(assets) +
          ';self.GRAPH_VERSION="graph-shell-' +
          shellVersion(assets) +
          '";\n' +
          readFileSync(new URL('./graph-shell.js', import.meta.url), 'utf8');
        this.emitFile({ type: 'asset', fileName: 'graph-shell.js', source });
      },
    },
  ],
  // Map only the test preview's own Origin to Wrangler's loopback origin.
  preview: {
    proxy: process.env.T4_WORKER
      ? {
          '/v2': {
            target: process.env.T4_WORKER,
            ws: true,
            changeOrigin: true,
            configure(proxy) {
              function forward(
                outgoing: import('node:http').ClientRequest,
                incoming: import('node:http').IncomingMessage,
              ) {
                if (
                  incoming.headers.origin &&
                  incoming.headers.origin === process.env.T4_WEB &&
                  process.env.T4_WORKER
                )
                  outgoing.setHeader('Origin', process.env.T4_WORKER);
              }
              proxy.on('proxyReq', forward);
              proxy.on('proxyReqWs', forward);
            },
          },
        }
      : undefined,
  },
  build: { target: 'esnext' },
  server: { host: '127.0.0.1', port: 5173 },
  test: { include: ['test/**/*.test.ts'] },
});
