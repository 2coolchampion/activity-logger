import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const chrome = '/usr/bin/google-chrome';
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60000,
  expect: { timeout: 10000 },
  use: {
    browserName: 'chromium',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROME_PATH || (existsSync(chrome) ? chrome : undefined),
    },
    viewport: { width: 1440, height: 1100 },
    permissions: ['clipboard-read', 'clipboard-write'],
  },
});
