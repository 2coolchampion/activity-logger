import { action, searchFor, details } from './palette';
import { parseHeartbeat, type PresenceSnapshot } from '@activity-logger/core/presence';
import { expect, test } from '@playwright/test';
import type { Phase2Item } from '@activity-logger/core';
import { preview } from 'vite';
import { port } from './harness';

test.describe.configure({ retries: 0 });
let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });

const source = (kind: Phase2Item['kind'], text: string): Phase2Item => ({
  entity_id: crypto.randomUUID(), revision: 1, kind, text, source_ids: [], status: 'ready',
});
const hit = ({ entity_id, revision, kind, source_ids }: Phase2Item) =>
  ({ entity_id, revision, kind, source_ids, score: 1, similarity: 0.94, snippet: 'Never render remote snippets' });

test('Canvas shows sync status and returns to sign-in when access changes', async ({ page }) => {
  const expires_at = new Date(Date.now() + 600000).toISOString();
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/session', route => route.fulfill({
    json: { authenticated: true, allow_secret: false, tenant_id: 'owner', expires_at },
  }));
  await page.route('**/v2/actions', route => route.fulfill({ json: { actions: [{ name: 'source_list' }] } }));
  await page.route('**/v2/actions/source_list', route => route.fulfill({ json: { items: [], next: null } }));
  await page.goto(server.resolvedUrls!.local[0]);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');
  await action(page, 'Streamer Mode');
  await expect(page.getByRole('status')).toHaveText('Hidden in Streamer Mode');
  await action(page, 'Streamer Mode');
  await page.locator('.status-pill').click();
  await expect(page.locator('.status-popover')).toBeVisible();

  const pending = Promise.withResolvers<void>();
  await page.route('**/v2/actions', async route => {
    await pending.promise;
    await route.fulfill({ json: { actions: [] } });
  });
  await button('Refresh library').click();
  try {
    await expect(page.locator('.status-pill')).toHaveAccessibleName('Checking sync…');
  } finally { pending.resolve(); }
  await expect(page.getByRole('status')).toHaveText('Sync is disabled.');
  await page.route('**/v2/session', route => route.fulfill({ status: 503 }));
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Workspace unavailable. Sign in or reconnect.');
});

test('hybrid search keeps keyboard selection, filters offline and withdraws revoked descendants', async ({ page, context }) => {
  const voice = { ...source('voice', 'Čamac na rijeci'), source_id: 'River recording' };
  const image = { ...source('image', ''), source_id: 'Harbor photo', visual: {
    style: 'Collage', composition: 'Radial', palette: ['Indigo'],
  } };
  const turn = { ...source('turn', 'Use the ferry'), role: 'speaker' };
  const idea = { ...source('idea', 'Ferry route'), source_ids: [turn.entity_id] };
  let items = [voice, image, turn, idea];
  const expires_at = new Date(Date.now() + 600000).toISOString();
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, tenant_id: 'owner', expires_at });
    if (path === '/v2/actions') return send({ actions: [{ name: 'source_list' }] });
    if (path.endsWith('/source_list')) return send({ items, next: null });
    if (path.endsWith('/hybrid_search')) {
      const { query } = route.request().postDataJSON();
      if (query === 'old') {
        await slow;
        return send({ hits: [hit(idea)] });
      }
      return send({ hits: [hit(voice), hit(image), hit(image), { ...hit(idea), revision: 2 }] });
    }
    return send({ hits: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await expect(page.locator('[data-ready=true]')).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const search = page.getByLabel('Search canvas');
  const results = page.locator('[data-slot=cluster]');
  await page.keyboard.press('Control+/');
  await expect(search).toBeFocused();
  const first = page.waitForRequest('**/v2/actions/hybrid_search');
  await searchFor(page, 'old');
  await first;
  await searchFor(page, 'čamac');
  await search.press('ArrowDown');
  await expect(results.locator('[data-active=true]')).toContainText('River recording');
  await expect(results).toHaveCount(2);
  release();
  await expect(results.locator('[data-active=true]')).toContainText('River recording');
  await expect(page.locator('body')).not.toContainText('Never render remote snippets');
  await search.press('Shift+Enter');
  await expect(page.locator('[data-peek-depth="1"]')).toContainText('Čamac');
  await page.keyboard.press('Escape');
  await action(page, 'Streamer Mode');
  await searchFor(page, 'čamac');
  await expect(results).toHaveCount(1);
  await action(page, 'Streamer Mode');
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  await searchFor(page, '#indigo #collage');
  await expect(results).toContainText('Harbor photo');
  await searchFor(page, 'čamac');
  await expect(results).toContainText('River recording');
  await searchFor(page, 'ferry');
  await expect(results).toHaveCount(1);
  await search.press('Shift+Enter');
  await page.getByRole('button', { name: /turn · speaker/ }).click();
  await expect(page.locator('[data-peek-depth="2"]')).toContainText('Use the ferry');
  items = [voice];
  await context.setOffline(false);
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');
  await expect(page.locator('[data-peek-depth]')).toHaveCount(0);
  await searchFor(page, '#indigo');
  await expect(results).toHaveCount(0);
  await context.setOffline(true);
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  await page.reload();
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  await searchFor(page, 'ferry');
  await expect(results).toHaveCount(0);
  await searchFor(page, 'čamac');
  await expect(results).toContainText('River recording');
});

test('upload, authenticated Peek, generated bitmap, manual lock and one-click rollback', async ({ page }) => {
  const image = { ...source('image', ''), source_id: 'Photo' };
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const items: Phase2Item[] = [];
  const book = { entity_id: crypto.randomUUID(), revision: 1, active_model_id: 'first', previous_model_id: null as string | null,
    candidate: null, health: 'ready', spent_micros: 0, audit: [] };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg/M9QDwADhQGA0ysgVAAAAABJRU5ErkJggg==', 'base64');
  const webp = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAEAfQ/4z+BSKi/wEA', 'base64');
  const media = new Map([
    ['webp', { contentType: 'image/webp', body: webp }],
    ['original', { contentType: 'image/png', body: png }],
    ['candy', { contentType: 'image/png', body: png }],
  ]);
  const actions = ['source_list', 'media_stage', 'media_finalize', 'candy_configure', 'candy_generate',
    'candy_set', 'candy_status', 'candy_propose', 'candy_rollback'];
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  // A local fetch double prevents the signed PUT from leaving Chrome.
  await page.addInitScript(() => {
    const request = window.fetch;
    window.fetch = (url, init) => init?.method === 'PUT' ? Promise.resolve(new Response()) : request(url, init);
  });
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, tenant_id: 'owner', expires_at });
    if (path === '/v2/actions') return send({ actions: actions.map(name => ({ name })) });
    if (path.startsWith('/v2/media/')) {
      const asset = media.get(path.split('/').at(-1)!);
      return route.fulfill(asset ?? { status: 404 });
    }
    const input = route.request().postDataJSON();
    const receipt = (row: typeof book | Phase2Item) => send({ entity_id: row.entity_id, revision: row.revision, status: 'ready' });
    switch (path.split('/').at(-1)) {
      case 'source_list': return send({ items, next: null });
      case 'media_stage': return send({ upload_id: crypto.randomUUID(), expires_at, headers: {},
        put_url: 'https://' + '0'.repeat(32) + '.r2.cloudflarestorage.com/stage' });
      case 'media_finalize': items.push(image); return receipt(image);
      case 'media_read': return send({ url: '/v2/media/' + image.entity_id + '/' + input.variant, mime: media.get(input.variant)!.contentType });
      case 'candy_generate':
        image.revision++;
        image.candy = { private_asset: true, locked: false, material: 'retro-crt' };
        return receipt(image);
      case 'candy_set':
        expect(input.base_revision).toBe(image.revision);
        image.revision++;
        image.candy = { ...image.candy, private_asset: false, locked: true, catalog: input.catalog };
        return receipt(image);
      case 'candy_status': return send(book);
      case 'candy_propose':
        book.previous_model_id = book.active_model_id;
        book.active_model_id = input.candidate;
        book.revision++;
        return receipt(book);
      case 'candy_rollback':
        expect(input.base_revision).toBe(book.revision);
        book.active_model_id = book.previous_model_id!;
        book.previous_model_id = null;
        book.revision++;
        return receipt(book);
      default: return send({ hits: [] });
    }
  });
  await page.goto(server.resolvedUrls!.local[0]);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await action(page, 'Quick Create');
  await page.getByText('Advanced', { exact: true }).click();
  await page.getByLabel('Source type').selectOption('media');
  await page.getByLabel(/Original file/).setInputFiles({ name: 'Photo', mimeType: 'image/png', buffer: png });
  await button('Save source').click();
  await expect(page.locator('.center .source-media img')).toHaveAttribute('src', /^blob:/);
  await expect(page.locator('.center .source-media img')).toHaveJSProperty('naturalWidth', 1);
  await searchFor(page, '#image');
  await page.getByRole('option', { name: 'Photo' }).click({ button: 'right' });
  await expect(page.locator('.peek .source-media img')).toHaveAttribute('src', /^blob:/);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await details(page);
  await page.getByText(/Customize Candy/).click();
  await button('Generate Candy').click();
  await expect(page.locator('.center .card-meta .candy-sticker img')).toHaveAttribute('src', /^data:image\/png/);
  await details(page);
  if (!await button('project').isVisible()) await page.getByText(/Customize Candy/).click();
  await button('project').click();
  await expect(page.locator('.center .source-details')).toContainText('Customize Candy · Locked');
  await details(page);
  await expect(page.getByText('Customize Candy · Locked')).toBeVisible();
  await expect(page.locator('.center .card-meta .candy-sticker')).toHaveAttribute('data-material', 'retro-crt');
  await action(page, 'Memory Icon settings');
  await page.getByLabel('Candidate model').fill('second');
  await button('Run canary').click();
  await button('Roll back to first').click();
  await expect(page.locator('dialog h3')).toHaveText('first');
});

test('restricted login, lost chat receipt, ordered Peek and logout across tabs', async ({ page, context }) => {
  const url = server.resolvedUrls!.local[0];
  const chat = { ...source('conversation', ''), source_id: 'Field study' };
  const children = ['Question', 'Answer'].map((text, i) => ({
    ...source('turn', text), role: i ? 'assistant' : 'user', source_ids: [chat.entity_id],
  }));
  chat.source_ids = children.map(child => child.entity_id);
  const auth = { authenticated: true, tenant_id: 'test', expires_at: new Date(Date.now() + 600000).toISOString() };
  let signedIn = false;
  let saved: string | undefined;
  await context.routeWebSocket('**/v2/sync/ws', () => {});
  await context.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session/login') {
      const { allow_media, allow_providers, allow_secret, allow_candy_admin, allow_playbooks } = route.request().postDataJSON();
      expect([allow_media, allow_providers, allow_secret, allow_candy_admin, allow_playbooks]).toEqual([false, false, false, false, false]);
      signedIn = true;
      return send(auth);
    }
    if (path === '/v2/session/logout') {
      signedIn = false;
      return send({ authenticated: false });
    }
    if (!signedIn) return route.fulfill({ status: 401 });
    if (path === '/v2/session') return send(auth);
    if (path === '/v2/actions') return send({ actions: [{ name: 'source_list' }, { name: 'import_chat' }] });
    if (path.endsWith('/source_list')) return send({ items: saved ? [chat, ...children.slice().reverse()] : [], next: null });
    if (path.endsWith('/source_get')) return send({ item: chat, children });
    if (path.endsWith('/import_chat')) {
      const body = route.request().postData()!;
      if (!saved) {
        saved = body;
        return route.abort();
      }
      expect(body === saved).toBe(true);
      return send({ entity_id: chat.entity_id, revision: 1, status: 'ready' });
    }
    return send({ hits: [] });
  });
  await page.goto(url);
  await page.getByLabel('Owner code').fill('test');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await action(page, 'Quick Create');
  await page.getByText('Advanced', { exact: true }).click();
  await page.getByLabel('Source type').selectOption('conversation');
  await page.getByLabel('Source ID').fill('Field study');
  await page.getByLabel(/Ordered turns/).fill(JSON.stringify(children.map(({ role, text }, i) => ({ id: 't' + i, role, text }))));
  await button('Save source').click();
  await button('Retry import').click();
  const links = page.locator('.center .source-links button');
  await expect(links).toHaveText(['turn · user · Question', 'turn · assistant · Answer']);
  await links.last().click();
  await expect(page.locator('.peek')).toContainText('Answer');
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.locator('.center')).toContainText('Field study');
  await action(page, 'Sign out');
  await expect(peer.getByLabel('Owner code')).toBeVisible();
  await expect(page.getByText('Signed out.')).toBeVisible();
  await expect(page.locator('.peek')).toHaveCount(0);
  await expect(peer.locator('body')).not.toContainText('Field study');
});

test('silent socket checks keep the last safe offline copy and remove protected results on focus', async ({ page, context }) => {
  await page.clock.install();
  const note = source('text', 'Keep this note');
  const photo = { ...source('image', 'Private harbor'), visual: {
    palette: ['Vermilion'], style: 'Modern', composition: 'Radial',
  } };
  let items: Phase2Item[] = [note, photo];
  const expires_at = new Date(Date.now() + 600000).toISOString();
  let pause: Promise<void> | undefined;
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, tenant_id: 'owner', expires_at });
    if (path === '/v2/actions') return send({ actions: [{ name: 'source_list' }] });
    if (path.endsWith('/source_list')) {
      await pause;
      return send({ items, next: null });
    }
    return send({ hits: [hit(photo)] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const search = page.getByLabel('Search canvas');
  await searchFor(page, 'remote-only');
  const results = page.locator('[data-slot=cluster]');
  await expect(results).toContainText('Private harbor');

  // Going offline mid-poll must not destroy the authorized replica.
  let resume!: () => void;
  pause = new Promise(resolve => { resume = resolve; });
  const pending = page.waitForRequest('**/v2/actions/source_list');
  await page.clock.fastForward(60000);
  await pending;
  await expect(results).toContainText('Private harbor');
  await expect(search).toBeFocused();
  await context.setOffline(true);
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  resume();
  await page.reload();
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  await searchFor(page, '#vermilion');
  await expect(results).toContainText('Private harbor');
  await context.setOffline(false);
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');

  await action(page, 'Vermilion');
  await expect(search).toHaveValue('#vermilion');
  items = [{ ...note, text: 'Restricted projection' }];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.center')).toContainText('Restricted projection');
  await expect(search).toHaveValue('');
  await expect(page.locator('body')).not.toContainText('Private harbor');
  await page.keyboard.press('Control+k');
  await expect(page.locator('dialog')).not.toContainText('Vermilion');
  await page.keyboard.press('Control+/');
  const response = page.waitForResponse('**/v2/actions/hybrid_search');
  await searchFor(page, 'remote-only');
  await response;
  await expect(results).toHaveCount(0);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Offline · Cached copy');
  await searchFor(page, '#vermilion');
  await expect(results).toHaveCount(0);
});

test('a session switch during a background list cannot publish or cache mixed sources', async ({ page, context }) => {
  const original = source('text', 'First account');
  const other = source('text', 'Second account');
  const expires_at = new Date(Date.now() + 600000).toISOString();
  let tenant_id = 'one';
  let switching = false;
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, tenant_id, expires_at });
    if (path === '/v2/actions') return send({ actions: [{ name: 'source_list' }] });
    if (path.endsWith('/source_list')) {
      if (switching) tenant_id = 'two';
      return send({ items: [switching ? other : original], next: null });
    }
    return send({ hits: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await expect(page.locator('.center')).toContainText('First account');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  switching = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('Owner code')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('First account');
  await expect(page.locator('body')).not.toContainText('Second account');
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByLabel('Owner code')).toBeVisible();
});

test('pending enrichment can be retried manually once per click against the displayed revision', async ({ page }) => {
  const item: Phase2Item = { ...source('text', 'Interrupted'), revision: 7, status: 'pending' };
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const retries: unknown[] = [];
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (json: unknown) => route.fulfill({ json });
    if (path === '/v2/session') return send({ authenticated: true, tenant_id: 'owner', expires_at });
    if (path === '/v2/actions') return send({ actions: [{ name: 'source_list' }, { name: 'enrichment_retry' }] });
    if (path.endsWith('/source_list')) return send({ items: [item], next: null });
    if (path.endsWith('/enrichment_retry')) {
      retries.push(route.request().postDataJSON());
      await pending;
      item.revision++;
      return send({ entity_id: item.entity_id, revision: item.revision, status: item.status });
    }
    return send({ hits: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  const retry = page.getByRole('button', { name: 'Retry enrichment' });
  await details(page);
  await retry.click();
  await expect(retry).toBeDisabled();
  resume();
  await expect(page.locator('.center')).toContainText('Revision 8');
  await details(page);
  await expect(retry).toBeEnabled();
  expect(retries).toEqual([{ entity_id: item.entity_id, base_revision: 7, operation_id: expect.any(String) }]);
});

test('Phase 3 library publishes graph presence and clears focus on blur without dropping its mask socket', async ({ page, context }) => {
  const items = [source('text', 'River'), source('text', 'Hill')];
  const [first, second] = items.map(item => item.entity_id);
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const frames: (PresenceSnapshot | null)[] = [];
  let sockets = 0, closed = 0;
  let focus!: (id: string) => void;
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.routeWebSocket(/\/v2\/presence\/ws\?tab=/, socket => {
    sockets++;
    socket.onClose(() => { closed++; });
    socket.onMessage(raw => {
      const heartbeat = parseHeartbeat(String(raw));
      if (!heartbeat) throw Error('Invalid heartbeat');
      frames.push(heartbeat.snapshot);
    });
    focus = id => socket.send(JSON.stringify({ type: 'focus', entity_ids: [id] }));
  });
  await page.route('**/v2/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v2/session') return route.fulfill({ json: {
      authenticated: true, tenant_id: 'owner', allow_secret: false, expires_at,
    } });
    if (path === '/v2/actions') return route.fulfill({ json: {
      actions: [{ name: 'source_list' }, { name: 'read_skill' }],
    } });
    return route.fulfill({ json: { items, next: null } });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await expect.poll(() => frames.at(-1)).toMatchObject({
    local_only: false, local: [], selection: null, visible: expect.arrayContaining([first]),
    focus: [first], streamer_mode: false,
  });
  focus(second);
  await expect(page.locator('[data-slot=center]')).toHaveAttribute('data-entity', second);
  await expect.poll(() => frames.at(-1)?.focus).toEqual([second]);
  await action(page, 'Streamer Mode');
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online · Streamer Mode');
  await expect.poll(() => frames.at(-1)).toMatchObject({ streamer_mode: true, focus: [], visible: [] });
  // Playwright normally keeps all tabs focused. Restore Chrome's native focus
  // behavior and switch away without unloading the protected Canvas.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const other = await context.newPage();
  await other.bringToFront();
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
  await expect.poll(() => frames.at(-1)).toBeNull();
  expect(frames.filter(frame => frame !== null).at(-1)?.streamer_mode).toBe(true);
  expect([sockets, closed]).toEqual([1, 0]);
  await page.bringToFront();
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await expect.poll(() => frames.at(-1)?.streamer_mode).toBe(true);
  await action(page, 'Streamer Mode');
  await expect.poll(() => frames.at(-1)?.streamer_mode).toBe(false);
  expect([sockets, closed]).toEqual([1, 0]);
});

test('Playbook consent is independent and discovery gates Candy and runner actions', async ({ page }) => {
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const item = source('text', 'Trip');
  const book = crypto.randomUUID(), sensor = crypto.randomUUID(), view_id = crypto.randomUUID();
  const source_revision = 'a'.repeat(64);
  const actions = ['source_list', 'read_skill', 'candy_status', 'candy_configure', 'candy_set',
    'playbook_preview', 'sensor_refresh'];
  const view = (name: string) => ({ view_id, slots: [{
    slot_key: 'runner', status: 'resolved', runner_id: crypto.randomUUID(), name, instructions: null, detail: null,
  }] });
  let signedIn = false;
  let refreshes = 0;
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.routeWebSocket(/\/v2\/presence\/ws\?tab=/, () => {});
  await page.route('**/v2/**', route => {
    const send = (json: unknown) => route.fulfill({ json });
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/v2/session/login') {
      const { allow_playbooks, allow_candy_admin, allow_providers, allow_media } = request.postDataJSON();
      expect([allow_playbooks, allow_candy_admin, allow_providers, allow_media]).toEqual([true, true, false, false]);
      signedIn = true;
      return send({ authenticated: true });
    }
    if (path === '/v2/session') return send({ authenticated: signedIn, tenant_id: 'owner', allow_secret: false, expires_at });
    if (path === '/v2/actions') return send({ actions: actions.map(name => ({ name })) });
    if (path.endsWith('/source_list')) return send({ items: [item], next: null });
    if (path.endsWith('/candy_status')) return send({ entity_id: crypto.randomUUID(), revision: 1,
      active_model_id: 'current', previous_model_id: 'old', candidate: null, health: 'ready', spent_micros: 0, audit: [] });
    if (path.endsWith('/playbook_preview')) {
      expect(request.postDataJSON()).toEqual({ playbook_id: book, scope: 'global', quota: 0 });
      return send({ revision: 3, source_revision, before: view('First runner'), after: view('Backup runner'),
        health: 'ready', last_run: null, fact: { source_sensor_id: sensor, verified_at: new Date().toISOString(),
          stale_after: expires_at, stale: false, quota: 5 + refreshes } });
    }
    if (path.endsWith('/sensor_refresh')) {
      expect(request.postDataJSON()).toEqual({ playbook_id: book, scope: 'global', operation_id: expect.any(String),
        base_revision: 3, source_revision });
      refreshes++;
      return send({ run_id: crypto.randomUUID(), status: 'ready' });
    }
    return route.abort();
  });
  await page.goto(server.resolvedUrls!.local[0]);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByLabel('Owner code').fill('test');
  await page.getByLabel(/Manage Candy/).check();
  const grant = page.getByLabel(/Allow Playbook execution/);
  await expect(grant).not.toBeChecked();
  await grant.check();
  await button('Sign in').click();
  await details(page);
  await page.getByText(/Customize Candy/).click();
  await expect(button('Generate Candy')).toBeDisabled();
  await expect(button('project')).toBeEnabled();
  await action(page, 'Memory Icon settings');
  await expect(page.getByText('Set Candy policy')).toBeVisible();
  await expect(button('Roll back to old')).toHaveCount(0);
  await expect(button('Run canary')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await action(page, 'Runner');
  await page.getByLabel('Playbook ID').fill(book);
  await button('Shadow preview').click();
  await expect(page.locator('.runner-views')).toContainText('First runner');
  await expect(page.locator('.runner-views')).toContainText('Backup runner');
  await expect(page.getByText(/Quota 5/)).toBeVisible();
  expect(refreshes).toBe(0);
  await expect(button('Deploy current View to inbox')).toHaveCount(0);
  await button('Refresh Sensor').click();
  await expect(page.getByText(/Quota 6/)).toBeVisible();
  expect(refreshes).toBe(1);
  await page.getByLabel('Hypothetical quota').fill('2');
  await expect(button('Refresh Sensor')).toHaveCount(0);
});
