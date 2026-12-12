import react from '@vitejs/plugin-react';
import wasm from 'vite-plugin-wasm';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react(), wasm()],
  optimizeDeps: { exclude: ['loro-crdt'] },
  build: { target: 'esnext' },
  server: { host: '127.0.0.1', port: 5173 },
  test: { include: ['test/**/*.test.ts'] },
});
