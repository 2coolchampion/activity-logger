import { test, expect, type Page } from '@playwright/test';
import { preview } from 'vite';
import { port } from './harness';
import { action } from './palette';

export function learningWorkspace() {
  let server: Awaited<ReturnType<typeof preview>>;
  test.beforeAll(async () => {
    server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
  });
  test.afterAll(async () => {
    await server?.close();
  });
  return async (page: Page) => {
    const expires_at = new Date(Date.now() + 600000).toISOString();
    const items = ['River', 'Forest'].map((text) => ({
      text,
      entity_id: crypto.randomUUID(),
      kind: 'text',
      status: 'ready',
      source_ids: [],
      revision: 1,
    }));
    let revoked = false;
    await page.routeWebSocket('**/v2/sync/ws', () => {});
    await page.route('**/v2/**', (route) => {
      if (revoked) return route.fulfill({ status: 401, json: {} });
      const endpoint = route.request().url().split('/').at(-1);
      const json =
        endpoint === 'session'
          ? { authenticated: true, tenant_id: 'owner', allow_secret: false, expires_at }
          : endpoint === 'actions'
            ? { actions: [{ name: 'source_list' }] }
            : endpoint === 'source_list'
              ? { items, next: null }
              : { hits: [] };
      return route.fulfill({ json });
    });
    await page.goto(server.resolvedUrls!.local[0]);
    await expect(page.locator('.canvas-stage[data-ready=true]')).toBeVisible();
    return () => {
      revoked = true;
    };
  };
}
export async function library(page: Page, title: string) {
  await action(page, 'Feature List / Changelog');
  await page.getByLabel('Find a lesson').fill(title);
  return page.getByRole('article', { name: title, exact: true });
}
