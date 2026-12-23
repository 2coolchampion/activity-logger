import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type KolkoStore } from '@kolko/server';
import { expect, test as base } from '@playwright/test';

export const test = base.extend<{ app: { url: string; store: KolkoStore } }>({
  app: async ({ page }, use) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kolko-e2e-'));
    const app = createServer({ dataDir, staticDir: join(import.meta.dirname, '../dist') });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() !== 'error') return;
      // Chromium also logs the HTTP status of the deliberately rejected cycle.
      if (message.location().url.endsWith('/api/edges') && /^Failed to load resource: .*409/.test(message.text())) return;
      errors.push(message.text());
    });
    try {
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      const address = app.server.address();
      if (!address || typeof address === 'string') throw Error('Missing TCP port');
      await use({ url: 'http://127.0.0.1:' + address.port, store: app.store });
      expect(errors).toEqual([]);
    } finally {
      // Chromium can leave speculative connections open until the page fixture closes.
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
});
