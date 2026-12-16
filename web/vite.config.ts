import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import wasm from 'vite-plugin-wasm';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ command }) => ({
  // The production browser entry uses synchronous XHR. Let vite-plugin-wasm
  // fetch the precached binary asynchronously, as in development.
  resolve: {
    alias: command === 'build' ? [{ find: /^loro-crdt$/, replacement: 'loro-crdt/bundler' }] : [],
  },
  plugins: [
    react(),
    wasm(),
    {
      name: 'graph-offline-shell',
      generateBundle(_, bundle) {
        const shell = '/';
        const assets = [
          '/journal.svg',
          '/manifest.webmanifest',
          ...Object.keys(bundle)
            .filter((name) => /\.(js|css|wasm)$/.test(name))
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
  optimizeDeps: { exclude: ['loro-crdt'] },
  build: { target: 'esnext' },
  server: { host: '127.0.0.1', port: 5173 },
  test: { include: ['test/**/*.test.ts'] },
}));
