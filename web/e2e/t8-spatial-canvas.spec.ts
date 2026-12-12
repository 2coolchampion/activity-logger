import { expect, test } from '@playwright/test';
import { preview } from 'vite';
import { port } from './harness';

let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });

test('local canvas keeps native editors and protected search offline', async ({ page, context }) => {
  await page.setViewportSize({ width: 2000, height: 950 });
  await page.goto(server.resolvedUrls!.local[0] + '?canvas=1');
  await expect(page.locator('[data-ready=true]')).toBeVisible();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  const reload = await page.reload();
  expect(reload?.fromServiceWorker()).toBe(true);
  await expect(page.locator('[data-ready=true]')).toBeVisible();
  await expect(page.locator('.ProseMirror')).toContainText('JuniperQuay');

  const requests: string[] = [];
  await page.route('**/*', route => {
    requests.push(route.request().url());
    return route.abort();
  });
  const centers = page.locator('[data-slot=center]');
  const editors = page.locator('.ProseMirror');
  const ids = () => centers.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-entity')));
  async function checkWidths() {
    const ch = await page.locator('.canvas-ruler').evaluate(el => el.getBoundingClientRect().width / 10);
    for (const box of await centers.all()) {
      const width = (await box.boundingBox())!.width;
      expect(width / ch).toBeGreaterThanOrEqual(60);
      expect(width / ch).toBeLessThanOrEqual(70);
    }
  }
  await expect(centers).toHaveCount(1);
  await checkWidths();
  await page.locator('[data-entity=route] button').click();
  await expect(editors).toHaveCount(2);
  await checkWidths();
  await page.setViewportSize({ width: 2100, height: 890 });
  const stage = page.locator('.canvas-stage');
  await expect(stage).toHaveAttribute('data-viewport-width', '2100');
  await expect(stage).toHaveAttribute('data-viewport-height', String(await stage.evaluate(el => el.clientHeight)));
  await expect(stage).toHaveAttribute('data-history-pending', 'false');
  await expect(page.locator('[data-lod=candy]').first()).toBeVisible();
  const positions = () => page.locator('[data-slot=periphery]').evaluateAll(nodes =>
    nodes.map(node => [node.getAttribute('data-entity'), (node as HTMLElement).style.transform]));
  const before = await positions();
  expect(before.length).toBeGreaterThan(2);
  expect(before.every(([, transform]) => transform?.startsWith('translate3d'))).toBe(true);
  const editor = editors.first();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' offline');
  expect(await positions()).toEqual(before);
  await page.keyboard.press('Control+Shift+ArrowLeft');
  const selection = () => page.evaluate(() => document.getSelection()?.toString());
  expect(await selection()).toBe('offline');
  expect(await positions()).toEqual(before);
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('offline');
  expect(await positions()).toEqual(before);
  await page.keyboard.press('End');
  await page.keyboard.press('Control+v');
  await expect(editor).toContainText('offlineoffline');
  expect(await positions()).toEqual(before);
  const original = await ids();
  const search = page.getByLabel('Search canvas');
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  // Start inside Chrome at a real keydown and wait through a paint opportunity
  // after the matching result mounts. Exclude Playwright IPC and polling time.
  await search.evaluate(input => {
    input.addEventListener('keydown', () => {
      performance.mark('query-key');
      function rendered() {
        if (!document.querySelector('[data-slot="cluster"][data-entity="field"]')) {
          requestAnimationFrame(rendered);
          return;
        }
        requestAnimationFrame(() => performance.measure('keyboardToRenderMs', 'query-key'));
      }
      requestAnimationFrame(rendered);
    }, { once: true });
  });
  await page.keyboard.press('j');
  await page.waitForFunction(() => performance.getEntriesByName('keyboardToRenderMs').length > 0);
  const keyboardToRenderMs = await page.evaluate(() => performance.getEntriesByName('keyboardToRenderMs')[0].duration);
  expect(keyboardToRenderMs).toBeGreaterThan(0);
  console.log('Tier 0 keyboard interaction', { keyboardToRenderMs });
  await search.fill('offlineoffline');
  await expect(page.locator('[data-slot=cluster]')).toHaveCount(1);
  await search.fill('');
  await expect(editor).toBeFocused();
  await page.keyboard.press('Control+k');
  await search.fill('trait:project coast');
  await expect(page.locator('[data-slot=cluster]')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: '#project · 1' })).toBeVisible();
  await search.fill('trait:project');
  await expect(page.locator('[data-slot=cluster]')).toHaveCount(6);
  await page.keyboard.press('Tab');
  for (const name of ['Today', 'Last 7 Days', 'All'])
    await expect(page.getByRole('heading', { name, exact: false })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toBeFocused();
  expect(await ids()).toEqual(original);
  await expect(editor).toContainText('offlineoffline');
  await page.keyboard.press('Control+z');
  await expect(editor).not.toContainText('offlineoffline');

  const body = page.locator('body');
  await expect(body).toContainText('JuniperQuay');
  await expect(body).toContainText('AmberVault');
  await page.keyboard.press('Control+a');
  expect(await selection()).toContain('JuniperQuay');
  for (const name of ['Streamer Mode', 'Narrow access']) {
    const toggle = page.getByRole('button', { name });
    await toggle.click();
    expect(await selection()).not.toContain('JuniperQuay');
    await expect(body).toContainText('[REDACTED]');
    for (const word of ['JuniperQuay', 'AmberVault', 'CobaltOrchid']) {
      expect(await body.textContent()).not.toContain(word);
      await page.keyboard.press('Control+k');
      await search.fill(word);
      await expect(page.getByText('No matches')).toBeVisible();
      await page.keyboard.press('Escape');
    }
    await toggle.click();
    await expect(editor).toContainText('JuniperQuay');
  }
  await page.locator('[data-entity=light] button').click();
  expect(await ids()).toEqual(['route', 'light']);
  await page.locator('[data-entity=counter] button').click();
  const nextFrame = page.getByLabel('Next frame');
  await nextFrame.click();
  await expect(page.locator('output')).toHaveText('1');
  expect(await ids()).toEqual(['light', 'counter']);
  for (const center of await centers.all()) {
    const separated = await center.evaluate(tile => {
      const header = tile.querySelector('header')!;
      const title = tile.querySelector('h2')!;
      return getComputedStyle(title).position === 'static' &&
        title.getBoundingClientRect().top >= header.getBoundingClientRect().bottom;
    });
    expect(separated).toBe(true);
  }
  for (const exit of ['escape', 'clear']) {
    await expect(nextFrame).toBeFocused();
    await page.keyboard.press('Control+k');
    await search.fill('kind:mini-app');
    await expect(page.locator('[data-slot=cluster]')).toHaveCount(1);
    if (exit === 'escape') await page.keyboard.press('Escape');
    else await search.fill('');
    await expect(nextFrame).toBeFocused();
    await expect(page.locator('output')).toHaveText('1');
  }
  const timing = await page.getByTestId('canvas-timing').evaluate(el => ({ ...el.dataset }));
  console.log('Tier 0 local measurements', timing);
  for (const key of ['rankMs', 'searchMs', 'layoutMs', 'previewMs'])
    expect(Number(timing[key])).toBeGreaterThanOrEqual(0);
  expect(requests).toEqual([]);
});

test('Canvas Streamer Mode masks the first live text projection in the same tab', async ({ page }) => {
  const base = server.resolvedUrls!.local[0];
  await page.goto(base + '?canvas=1');
  await page.getByRole('button', { name: 'Streamer Mode' }).click();
  await expect(page.locator('body')).toContainText('[REDACTED]');
  await page.route('**/v2/session', route => route.fulfill({ json: {
    tenant_id: 'demo', expires_at: new Date(Date.now() + 60000).toISOString(), allow_secret: true,
  } }));
  await page.route('**/v2/sync?*', route => route.fulfill({ json: { snapshot: { entities: [], traits: [] } } }));
  const firstRead = page.waitForRequest(request => new URL(request.url()).pathname === '/v2/sync');
  await page.goto(base + '?text=1');
  expect(new URL((await firstRead).url()).searchParams.get('streamer_mode')).toBe('1');
  await expect(page.getByRole('button', { name: 'Streamer Mode' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
});

test('a failed privacy write still revokes focused private content and search recovery', async ({ page }) => {
  await page.goto(server.resolvedUrls!.local[0] + '?canvas=1');
  await expect(page.locator('[data-ready=true]')).toBeVisible();
  await page.keyboard.press('Control+k');
  const search = page.getByLabel('Search canvas');
  await search.fill('AmberVault');
  await page.locator('[data-slot=cluster] button').click();
  const privateEditor = page.locator('[data-slot=center][data-entity=private] .ProseMirror');
  await privateEditor.click();
  await page.keyboard.press('Control+a');
  expect(await page.evaluate(() => document.getSelection()?.toString())).toContain('CobaltOrchid');
  await page.keyboard.press('Control+k');
  await search.fill('AmberVault');
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      write.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Streamer Mode' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not save');
  await expect(search).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(privateEditor).toHaveCount(0);
  await expect(page.locator('body')).toContainText('[REDACTED]');
  expect(await page.locator('body').textContent()).not.toMatch(/AmberVault|CobaltOrchid|JuniperQuay/);
  expect(await page.evaluate(() => document.getSelection()?.toString())).not.toContain('CobaltOrchid');
});
