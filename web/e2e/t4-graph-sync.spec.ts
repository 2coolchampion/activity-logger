import { test, expect } from '@playwright/test';
import { startGraphServers } from './t4-harness';

let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => {
  servers = await startGraphServers();
});
test.afterAll(async () => {
  await servers?.stop();
});

test('offline reload preserves edits and requires explicit recovery after a racing write', async ({
  page,
  browser,
  context,
}) => {
  const peer = await browser.newPage();
  try {
    await peer.goto(servers.web);
    const post = (path: string, input: Record<string, unknown>) =>
      peer.evaluate(
        async ({ path, input }) => {
          const response = await fetch('/v2/' + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
          });
          if (!response.ok) throw Error(path + ' failed ' + response.status);
          return response.json();
        },
        { path, input },
      );
    await post('session/login', { code: servers.code });
    const action = (name: string, input: Record<string, unknown>) =>
      post('actions/' + name + '?sync=1', { ...input, operation_id: crypto.randomUUID() });
    const { entity_id } = await action('entity_create', {});
    for (const [trait_name, sync_policy, data] of [
      ['#summary', 'eager', 'Start'],
      ['#run-log', 'lazy', 'History'],
    ]) {
      await action('schema_apply', { trait_name, sync_policy, schema: { type: 'string' } });
      await action('trait_put', { entity_id, trait_name, data });
    }
    let lazyRequests = 0;
    page.on('request', (r) => {
      if (r.url().includes('/v2/sync/lazy')) lazyRequests++;
    });
    await page.goto(servers.web + '/?sync=1');
    await page.getByLabel('Owner code').fill(servers.code);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const summary = page.getByRole('textbox', { name: /#summary/ });
    const status = page.getByRole('status');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(summary).toHaveValue('Start');
    expect(lazyRequests).toBe(0);
    await button('Load #run-log').click();
    await expect(page.getByRole('textbox', { name: /#run-log/ })).toHaveValue('History');
    expect(lazyRequests).toBe(1);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    async function disconnect(value: string) {
      await context.setOffline(true);
      await expect(status).toContainText('Offline');
      await summary.fill(value);
      await summary.locator('xpath=../..').getByRole('button', { name: 'Save trait' }).click();
      await expect(status).toContainText('1 pending');
      await page.reload();
      await expect(status).toContainText('1 pending');
      await expect(summary).toHaveValue(value);
    }
    await disconnect('Local edit');
    await action('trait_put', { entity_id, trait_name: '#summary', base_revision: 1, data: 'Racing edit' });
    await context.setOffline(false);
    const conflict = page.locator('.conflict');
    await expect(conflict).toContainText('Racing edit');
    await expect(conflict).toContainText('Local edit');
    await expect(button('Keep server version')).toBeVisible();
    await button('Save my version on latest revision').click();
    await expect(conflict).toHaveCount(0);
    await expect(status).toContainText('Cursor 7 · 0 pending');
    await expect(summary).toHaveValue('Local edit');
    await disconnect('Clean replay');
    await context.setOffline(false);
    await expect(status).toContainText('Cursor 8 · 0 pending');
    await expect(summary).toHaveValue('Clean replay');
    const result = await post('actions/trait_list', { entity_id, trait_names: ['#summary'] });
    expect(result?.traits[0].data).toBe('Clean replay');
  } finally {
    await peer.close();
  }
});
