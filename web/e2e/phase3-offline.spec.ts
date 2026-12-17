import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const entry = '/';

async function start(page: Page, origin = new URL(server.resolvedUrls!.local[0]).origin) {
  const boat = source('Čamac na rijeci');
  const state = {
    account_id: 'first', tenant_id: 'north', enabled: true, authenticated: true, failLogout: false,
    apiRequests: [] as string[],
    items: [{ ...source('Bread recipe'), source_id: 'Vessel log' }, boat, { ...source('Automobile'), source_ids: [boat.entity_id] }],
  };
  const expires_at = new Date(Date.now() + 600000).toISOString();
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.routeWebSocket(/\/v2\/presence\/ws\?tab=/, () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    state.apiRequests.push(path);
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: state.authenticated, allow_secret: false,
      tenant_id: state.tenant_id, account_id: state.account_id, expires_at });
    if (path === '/v2/actions') return send({ actions: state.enabled
      ? [{ name: 'source_list' }, { name: 'read_skill' }] : [{ name: 'source_list' }] });
    if (path.endsWith('/source_list')) return send({ items: state.items, next: null });
    if (path.endsWith('/logout')) {
      if (state.failLogout) return route.abort('internetdisconnected');
      state.authenticated = false;
      return send({});
    }
    return send({ hits: [] });
  });
  await page.goto(origin + entry);
  await expect(page.locator('footer')).toContainText('Synced · Online');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  return state;
}

async function inspect(page: Page, corrupt = false) {
  return page.evaluate(async corrupt => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('activity-graph');
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction(['session', 'replicas'], 'readwrite');
    const replicas = tx.objectStore('replicas').count();
    const sessionKeys = tx.objectStore('session').getAllKeys();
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
      replicas: replicas.result, sessionKeys: sessionKeys.result,
      items: snapshot?.items, history: snapshot?.history,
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

async function checkOfflineSearch(page: Page, state: Awaited<ReturnType<typeof start>>) {
  const search = page.getByLabel('Search canvas');
  const results = page.locator('[data-slot=cluster]');
  let requests = 0;
  const count = () => requests++;
  page.context().on('request', count);
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  await search.fill('čamac');
  await expect(results).toHaveText([/Čamac na rijeci/]);
  await search.fill('car');
  await search.fill('#text boat');
  await expect(results).toHaveText([/Čamac/]);
  await search.press('ArrowDown');
  await expect(results.locator('[data-active=true]')).toContainText('Čamac');
  await search.press('Shift+Enter');
  await expect(page.locator('[data-peek-depth="1"]')).toContainText('Čamac');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-peek-depth="1"]')).toHaveCount(0);
  await expect(search).toBeFocused();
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
  page.context().off('request', count);
  expect(requests).toBe(0);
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
  await expect(page.locator('footer')).toContainText('Offline · Cached copy');
  await checkOfflineSearch(page, state);
  const search = page.getByLabel('Search canvas');
  const results = page.locator('[data-slot=cluster]');
  await inspect(page, true);
  await page.reload();
  await expect(page.locator('footer')).toContainText('Offline · Cached copy');
  await expect.poll(async () => (await inspect(page)).consent).toBe(false);
  await search.fill('boat');
  await expect(results).toHaveCount(0);
  await search.fill('čamac');
  await expect(results).toHaveText([/Čamac/]);
});

async function reconnectAfterRevocation(page: Page, state: Awaited<ReturnType<typeof start>>, generation?: string) {
  state.items = [{ ...state.items[0], revision: 2, text: 'Garden' }, state.items[2]];
  await page.context().setOffline(false);
  await expect(page.locator('footer')).toContainText('Synced · Online');
  await expect.poll(async () => (await inspect(page)).rows).toEqual([
    { id: state.items[0].entity_id, revision: 2, sources: [], int8: true },
  ]);
  const saved = await inspect(page);
  expect(saved.generation).toBeTruthy();
  expect(saved.generation).not.toBe(generation);
  expect(saved.items).toEqual([state.items[0]]);
  expect(saved.history).toEqual([]);
  await page.getByLabel('Search canvas').fill('#text');
  await expect(page.locator('[data-slot=cluster]')).toHaveText([/Vessel log/]);
  await expect(page.locator('body')).not.toContainText(/Čamac|Automobile/);
}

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
  await expect(page.locator('footer')).toContainText('Offline · Cached copy');
  const search = page.getByLabel('Search canvas');
  await search.fill('boat');
  await expect(page.locator('[data-slot=cluster]')).toHaveText([/Čamac/]);
  await reconnectAfterRevocation(page, state, generation);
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
    await expect(page.locator('footer')).toContainText('Synced · Online');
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
  await expect(page.locator('footer')).toContainText('Offline · Cached copy');
  await page.getByLabel('Search canvas').fill('boat');
  await expect(page.locator('[data-slot=cluster]')).toHaveText([/Čamac/]);
  await page.clock.setFixedTime(new Date(Date.now() + 3600000));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText(/Session expired/)).toBeVisible();
  await expect(page.locator('[data-slot=cluster]')).toHaveCount(0);
  await expect.poll(async () => (await inspect(page)).present).toBe(false);
});

test.describe('canonical Static Assets router', () => {
  test.describe.configure({ retries: 0 });
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
  };
  let origin: string;
  let assets: string[];
  const requests: string[] = [];
  const router = createServer(async (req, res) => {
    const path = new URL(req.url!, origin).pathname;
    requests.push(path);
    if (path === '/index.html') return res.writeHead(307, { Location: '/' }).end();
    const file = join(dist, path === '/' ? 'index.html' : path);
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });

  test.beforeAll(async () => {
    const script = await readFile(join(dist, 'graph-shell.js'), 'utf8');
    assets = JSON.parse(script.match(/self\.GRAPH_ASSETS=(\[.*?\]);/)![1]);
    expect(assets).not.toContain('/');
    expect(assets).not.toContain('/index.html');
    for (const path of assets)
      expect(path).toMatch(/^\/(journal\.svg|manifest\.webmanifest|assets\/[^?]+\.(js|css))$/);
    await new Promise<void>((resolve, reject) => router.once('error', reject).listen(0, '127.0.0.1', resolve));
    const address = router.address();
    if (!address || typeof address === 'string') throw Error('Missing router port');
    origin = 'http://127.0.0.1:' + address.port;
  });
  test.afterAll(async () => {
    await new Promise<void>(resolve => router.close(() => resolve()));
  });

  async function staticOnly(page: Page) {
    const cached = await page.evaluate(async () => {
      const names = await caches.keys();
      const cache = await caches.open(names[0]);
      const shell = await cache.match('/');
      return {
        names, urls: (await cache.keys()).map(request => request.url).sort(),
        shell: shell && { status: shell.status, type: shell.type, redirected: shell.redirected, url: shell.url },
      };
    });
    expect(cached.names).toEqual([expect.stringMatching(/^graph-shell-/)]);
    expect(cached.shell).toEqual({ status: 200, type: 'basic', redirected: false, url: origin + '/' });
    expect(cached.urls).toEqual(['/', ...assets].map(path => origin + path).sort());
  }

  test('two offline reloads retain search and Peek, then reconnect removes revoked lineage', async ({ page, context }) => {
    const redirect = await fetch(origin + '/index.html', { redirect: 'manual' });
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('location')).toBe('/');
    const state = await start(page, origin);
    await enable(page);
    const generation = (await inspect(page)).generation;
    expect(generation).toBeTruthy();
    await page.evaluate(async () => {
      for (const path of ['/v2/session', '/v2/media/private']) {
        const response = await fetch(path);
        if (!response.ok) throw Error(path);
        await response.json();
      }
    });
    await staticOnly(page);
    await context.setOffline(true);
    await expect(page.locator('footer')).toContainText('Offline · Cached copy');
    // Chrome reports service-worker responses as page requests. Count actual
    // HTTP traffic at the router across both navigations and the search.
    requests.length = 0;
    state.apiRequests.length = 0;
    for (let reload = 0; reload < 2; reload++) {
      const response = await page.reload();
      expect(response?.status()).toBe(200);
      expect(response?.fromServiceWorker()).toBe(true);
      await expect(page).toHaveURL(origin + entry);
      await expect(page.locator('footer')).toContainText('Offline · Cached copy');
    }
    await checkOfflineSearch(page, state);
    expect(requests).toEqual([]);
    expect(state.apiRequests).toEqual([]);
    const probe = await context.newPage();
    expect((await probe.goto(origin + '/'))?.fromServiceWorker()).toBe(true);
    await expect(probe.getByRole('status')).toHaveText('Connect to sign in.');
    await expect(probe.locator('body')).not.toContainText(/Čamac|Automobile|Bread recipe/);
    await probe.close();

    await reconnectAfterRevocation(page, state, generation);
    await staticOnly(page);
  });

  for (const offline of [false, true]) {
    test((offline ? 'failed offline' : 'acknowledged online') + ' sign out purges all private data', async ({ page, context }) => {
      const state = await start(page, origin);
      await enable(page);
      expect((await inspect(page)).rows).toHaveLength(3);
      if (offline) {
        state.failLogout = true;
        await context.setOffline(true);
        await expect(page.locator('footer')).toContainText('Offline · Cached copy');
      }
      await page.evaluate(async () => {
        for (const key of ['activity-graph-session', 'text-selection', 'north:expiry:id:primary', 'north:expiry:id:secondary'])
          sessionStorage.setItem(key, 'private');
        const db = await new Promise<IDBDatabase>(resolve => {
          const open = indexedDB.open('activity-graph');
          open.onsuccess = () => resolve(open.result);
        });
        const tx = db.transaction('replicas', 'readwrite');
        tx.objectStore('replicas').put({ tenantId: 'north', policyFingerprint: 'restricted', snapshot: {} });
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      });
      expect((await inspect(page)).replicas).toBe(1);
      await button(page, 'Library').click();
      await button(page, 'Sign out').click();
      await expect(page.getByRole('status')).toContainText(offline ? 'Could not finish signing out' : 'Signed out.');
      expect(state.authenticated).toBe(offline);

      async function purged() {
        const saved = await inspect(page);
        expect(saved.replicas).toBe(0);
        expect(saved.sessionKeys).toEqual(['epoch', 'libraryEpoch']);
        const storage = await page.evaluate(() => ({
          sessionKeys: Object.keys(sessionStorage).filter(key =>
            ['canvas-library-session', 'activity-graph-session', 'text-selection'].includes(key) ||
            /:(primary|secondary)$/.test(key)),
          localKeys: Object.keys(localStorage),
          marker: localStorage.getItem('canvas-library-logout'),
        }));
        expect(storage).toEqual({
          sessionKeys: [],
          localKeys: offline ? ['canvas-library-logout'] : [],
          marker: offline ? '1' : null,
        });
        await expect(page.getByLabel('Owner code')).toBeVisible();
        await expect(page.locator('[data-slot=cluster]')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(/Čamac|Automobile|Bread recipe/);
        await staticOnly(page);
      }
      await purged();
      await context.setOffline(true);
      expect((await page.reload())?.fromServiceWorker()).toBe(true);
      await expect(page.getByRole('status')).toContainText(offline ? 'Signed out locally' : 'Connect to sign in');
      await purged();
      await context.setOffline(false);
      await page.reload();
      await expect(page.getByRole('status')).toContainText(offline ? 'Signed out locally' : 'Sign in to open your workspace');
      await purged();
    });
  }
});
