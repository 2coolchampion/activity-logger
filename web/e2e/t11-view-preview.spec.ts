import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { port } from './harness';

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({
    server: { host: '127.0.0.1', port: Number(await port()), strictPort: true, hmr: false },
  });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test('T11 local runner preview works offline without writes or outgoing events', async ({ page, context }) => {
  await page.addInitScript(() => {
    const events: string[] = [];
    Object.assign(window, { previewEvents: events });
    for (const [prototype, names] of [
      [BroadcastChannel.prototype, ['postMessage']],
      [WebSocket.prototype, ['send']],
      [IDBObjectStore.prototype, ['add', 'put', 'delete', 'clear']],
      [Storage.prototype, ['setItem', 'removeItem', 'clear']],
    ] as const) {
      for (const name of names) {
        const method = Reflect.get(prototype, name);
        Object.defineProperty(prototype, name, {
          value(this: unknown, ...args: unknown[]) {
            events.push(name);
            return Reflect.apply(method, this, args);
          },
        });
      }
    }
  });
  await page.goto(server.resolvedUrls!.local[0] + 'src/views/index.html?views=1');
  const cards = page.getByRole('article');
  await expect(cards).toHaveCount(2);
  const saved = () => page.evaluate(async () => ({
    databases: await indexedDB.databases(), local: { ...localStorage }, tab: { ...sessionStorage },
    events: (window as Window & { previewEvents?: string[] }).previewEvents,
  }));
  const initial = await saved();
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await context.setOffline(true);
  const apply = page.getByRole('button', { name: 'Apply to preview' });
  const names = ['Codex Business', 'Codex Personal', 'Antigravity Native', 'Unresolved'];
  for (let i = 0; i < 3; i++) {
    await page.getByRole('checkbox', { name: names[i] }).check();
    await apply.click();
    await expect(cards.locator('strong')).toHaveText([names[0], names[i + 1], names[0], names[i + 1]]);
  }
  await page.getByLabel('Scope').selectOption('client:studio');
  await expect(cards.getByText(/Private review/)).toHaveCount(2);
  await page.getByLabel('Streamer Mode').check();
  await expect(page.getByText(/Private review/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(cards.locator('strong')).toHaveText([names[0], names[0]]);
  await expect(cards.locator('h2')).toHaveText(['Planning brief', 'Review checklist']);
  await expect(page.getByRole('status')).toHaveText('0 of 2 Views changed');
  expect(await saved()).toEqual(initial);
  expect(requests).toEqual([]);
});
