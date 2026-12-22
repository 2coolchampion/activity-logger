import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  build: { target: 'esnext' },
  server: { host: '127.0.0.1', port: 5173 },
  test: { include: ['test/**/*.test.ts'] },
});
