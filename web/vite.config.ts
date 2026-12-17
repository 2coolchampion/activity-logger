import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'graph-offline-shell',
      generateBundle(_, bundle) {
        const shell = '/';
        const assets = [
          '/journal.svg',
          '/manifest.webmanifest',
          ...Object.keys(bundle)
            .filter((name) => /\.(js|css)$/.test(name))
            .map((name) => '/' + name),
        ];
        const source =
          'self.GRAPH_SHELL=' + JSON.stringify(shell) +
          ';self.GRAPH_ASSETS=' +
          JSON.stringify(assets) +
          ';self.GRAPH_VERSION="graph-shell-' +
          createHash('sha256').update(JSON.stringify({ shell, assets })).digest('hex').slice(0, 16) +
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
