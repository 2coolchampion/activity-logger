import { expect, test, type Page } from '@playwright/test';
import type { Phase2Item } from '@activity-logger/core';
import { preview } from 'vite';
import { port } from './harness';
import type { LibrarySnapshot } from '../src/library/cache';

test.describe.configure({ retries: 0 });
let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });

const source = (text: string): Phase2Item => ({
  entity_id: crypto.randomUUID(), kind: 'text', revision: 1, source_ids: [], status: 'ready', text,
});

async function start(page: Page) {
  const boat = source('Čamac na rijeci');
  const state = {
    account_id: 'first', tenant_id: 'north', enabled: true,
    items: [{ ...source('Bread recipe'), source_id: 'Vessel log' }, boat, { ...source('Automobile'), source_ids: [boat.entity_id] }],
  };
  const expires_at = new Date(Date.now() + 600000).toISOString();
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.routeWebSocket(/\/v2\/presence\/ws\?tab=/, () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, allow_secret: false,
      tenant_id: state.tenant_id, account_id: state.account_id, expires_at });
    if (path === '/v2/actions') return send({ actions: state.enabled
      ? [{ name: 'source_list' }, { name: 'read_skill' }] : [{ name: 'source_list' }] });
    if (path.endsWith('/source_list')) return send({ items: state.items, next: null });
    if (path.endsWith('/logout')) return send({});
    return send({ hits: [] });
  });
  await page.goto(server.resolvedUrls!.local[0] + '?canvas=1&phase2=1');
  await expect(page.locator('footer')).toContainText('Online');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  return state;
}

async function inspect(page: Page, corrupt = false) {
  return page.evaluate(async corrupt => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('activity-graph');
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction('session', 'readwrite');
    const store = tx.objectStore('session');
    const read = store.get('library');
    read.onsuccess = () => {
      const snapshot: LibrarySnapshot | undefined = read.result;
      if (corrupt && snapshot?.offline?.index) {
        snapshot.offline.index.rows[0].scale = NaN;
        store.put(snapshot, 'library');
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    const snapshot: LibrarySnapshot | undefined = read.result;
    const index = snapshot?.offline?.index;
    return {
      present: !!snapshot, consent: !!snapshot?.offline,
      generation: index?.generation, dimensions: index?.dimensions,
      rows: index?.rows.map(row => ({ id: row.id, revision: row.revision, sources: row.sources,
        int8: row.values instanceof Int8Array && row.values.length === index.dimensions &&
          row.values.some(n => n < 0) && row.scale > 0 })),
    };
  }, corrupt);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function enable(page: Page) {
  await button(page, 'Library').click();
  const checkbox = page.getByLabel('Offline related matches');
  await expect(checkbox).not.toBeChecked();
  await checkbox.click();
  await expect(page.getByText('Offline search ready')).toBeVisible();
  await button(page, 'Close library').click();
}

test('offline reload encodes novel queries, respects facets, cancels obsolete results and restores Peek', async ({ page, context }) => {
  const state = await start(page);
  expect((await inspect(page)).consent).toBe(false);
  await enable(page);
  const saved = await inspect(page);
  expect(saved.dimensions).toBe(384);
  expect(saved.generation).toBeTruthy();
  expect(saved.rows).toEqual(state.items.map(item => ({
    id: item.entity_id, revision: 1, int8: true, sources: item.source_ids,
  })));
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('footer')).toContainText('Offline');
  const search = page.getByLabel('Search canvas');
  const results = page.locator('[data-slot=cluster]');
  let requests = 0;
  context.on('request', () => requests++);
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  await search.fill('car');
  await search.fill('#text boat');
  await expect(results).toHaveText([/Čamac/]);
  await search.press('ArrowDown');
  await expect(results.locator('[data-active=true]')).toContainText('Čamac');
  await search.press('Shift+Enter');
  await expect(page.locator('[data-peek-depth="1"]')).toContainText('Čamac');
  await page.keyboard.press('Escape');
  await search.fill('car');
  await expect(results).toHaveText([/Automobile/]);
  await search.fill('boat');
  await expect(results).toHaveText([/Čamac/]);
  // A title-only lexical match and a synonym-only vector match have equal
  // reciprocal ranks. Repeat to prove deterministic tie-breaking.
  const expected = state.items.slice(0, 2).map(item => item.entity_id).sort();
  await search.fill('vessel');
  await expect(results).toHaveCount(2);
  const order = () => results.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-entity')));
  expect(await order()).toEqual(expected);
  await search.fill('boat');
  await expect(results).toHaveText([/Čamac/]);
  await search.fill('vessel');
  await expect(results).toHaveCount(2);
  expect(await order()).toEqual(expected);
  expect(requests).toBe(0);

  await inspect(page, true);
  await page.reload();
  await expect(page.locator('footer')).toContainText('Offline');
  await expect.poll(async () => (await inspect(page)).consent).toBe(false);
  await search.fill('boat');
  await expect(results).toHaveCount(0);
  await search.fill('čamac');
  await expect(results).toHaveText([/Čamac/]);
});

test('privacy changes purge vectors and reconnect replaces revoked lineage before reuse', async ({ page, context }) => {
  const state = await start(page);
  for (const name of ['Streamer Mode', 'Narrow access']) {
    await enable(page);
    await button(page, name).click();
    await expect.poll(async () => (await inspect(page)).consent).toBe(false);
    await button(page, name).click();
  }
  await enable(page);
  const generation = (await inspect(page)).generation;
  await context.setOffline(true);
  await expect(page.locator('footer')).toContainText('Offline');
  const search = page.getByLabel('Search canvas');
  await search.fill('boat');
  await expect(page.locator('[data-slot=cluster]')).toHaveText([/Čamac/]);
  state.items = [{ ...state.items[0], revision: 2, text: 'Garden' }, state.items[2]];
  await context.setOffline(false);
  await expect(page.locator('footer')).toContainText('Online');
  await expect.poll(async () => (await inspect(page)).rows).toEqual([
    { id: state.items[0].entity_id, revision: 2, sources: [], int8: true },
  ]);
  expect((await inspect(page)).generation).not.toEqual(generation);
  await expect(page.locator('body')).not.toContainText('Čamac');
  const apiCached = await page.evaluate(async () => {
    for (const name of await caches.keys())
      if ((await (await caches.open(name)).keys()).some(req => new URL(req.url).pathname.startsWith('/v2/'))) return true;
    return false;
  });
  expect(apiCached).toBe(false);
  state.enabled = false;
  await button(page, 'Library').click();
  await button(page, 'Refresh library').click();
  await expect.poll(async () => (await inspect(page)).consent).toBe(false);
  await expect(page.getByLabel('Offline related matches')).toHaveCount(0);
});

test('account and tenant changes require new consent, logout removes the entire snapshot', async ({ page }) => {
  const state = await start(page);
  for (const key of ['account_id', 'tenant_id'] as const) {
    await enable(page);
    state[key] = 'second';
    state.items = [source('Garden')];
    await button(page, 'Library').click();
    await button(page, 'Refresh library').click();
    await expect(page.getByText(/Session changed/)).toBeVisible();
    await expect.poll(async () => (await inspect(page)).present).toBe(false);
    await page.reload();
    await expect(page.locator('footer')).toContainText('Online');
    expect((await inspect(page)).consent).toBe(false);
  }
  await enable(page);
  await button(page, 'Library').click();
  await button(page, 'Sign out').click();
  await expect.poll(async () => (await inspect(page)).present).toBe(false);
});

test('expiry during an offline search withdraws the library and deletes its index', async ({ page, context }) => {
  await start(page);
  await enable(page);
  await context.setOffline(true);
  await expect(page.locator('footer')).toContainText('Offline');
  await page.getByLabel('Search canvas').fill('boat');
  await expect(page.locator('[data-slot=cluster]')).toHaveText([/Čamac/]);
  await page.clock.setFixedTime(new Date(Date.now() + 3600000));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText(/Session expired/)).toBeVisible();
  await expect(page.locator('[data-slot=cluster]')).toHaveCount(0);
  await expect.poll(async () => (await inspect(page)).present).toBe(false);
});
