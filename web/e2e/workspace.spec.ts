import { expect, test, type Page } from '@playwright/test';
import type { LibraryItem } from '@activity-logger/core';
import { preview } from 'vite';
import { port } from './harness';
import { action, searchFor } from './palette';

let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });

function note(source_id: string, text = 'Content'): LibraryItem {
  return { entity_id: crypto.randomUUID(), revision: 1, kind: 'text', source_id, text, source_ids: [], status: 'ready' };
}

async function start(page: Page, signedIn = true) {
  const items = [note('Alpha', 'W'.repeat(9000)), note('Bravo'), note('Charlie'), note('Delta')];
  items[1].source_ids = [items[2].entity_id];
  const queries: string[] = [];
  const writes: string[] = [];
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const auth = { authenticated: true, tenant_id: 'owner', allow_secret: false, expires_at };
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', route => {
    const request = route.request();
    const send = (json: unknown) => route.fulfill({ json });
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/login')) { signedIn = true; return send(auth); }
    if (!signedIn) return route.fulfill({ status: 401 });
    if (path.endsWith('/session')) return send(auth);
    if (path.endsWith('/actions')) return send({
      actions: ['source_list', 'import_text', 'media_stage', 'media_finalize'].map(name => ({ name })),
    });
    if (path.endsWith('/source_list')) return send({ items, next: null });
    if (path.endsWith('/hybrid_search')) queries.push(request.postDataJSON().query);
    if (path.endsWith('/import_text')) {
      writes.push(request.postData()!);
      if (writes.length === 1) return route.abort();
      const { source_id, text } = request.postDataJSON();
      const item = note(source_id, text);
      items.push(item);
      return send({ entity_id: item.entity_id, revision: 1, status: 'ready' });
    }
    return send({ hits: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  if (signedIn) await expect(page.locator('[data-ready=true]')).toBeVisible();
  return { items, queries, writes };
}

test('flat phone login, live system colors, persisted overrides and private status', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await start(page, false);
  await expect(page.locator('.brand, .library-login img')).toHaveCount(0);
  await expect(page.locator('input:checked')).toHaveCount(0);
  const color = page.locator('meta[name=theme-color]');
  await expect(color).toHaveAttribute('content', '#171717');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(color).toHaveAttribute('content', '#ffffff');
  await page.getByLabel('Owner code').fill('test');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await action(page, 'Dark');
  await expect(color).toHaveAttribute('content', '#171717');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await action(page, 'Light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(color).toHaveAttribute('content', '#ffffff');
  await action(page, 'System');
  await expect(color).toHaveAttribute('content', '#171717');
  await action(page, 'Streamer Mode');
  const status = page.locator('.status-pill');
  await status.hover();
  await expect(page.locator('.status-corner [role=tooltip]')).toHaveCSS('opacity', '1');
  await expect(status).toHaveAccessibleName(/Online · Streamer Mode/);
  await status.click();
  await expect(page.locator('.status-popover')).toContainText('Refresh library');
  await page.keyboard.press('Escape');
  await expect(status).toBeFocused();
  await action(page, 'Narrow access');
  await expect(page.locator('.center')).toHaveCount(0);
  await expect(status).toHaveAccessibleName(/Narrow access/);
});

test('palette drafts stay separate, keyboard wraps and Escape unwinds nested Peeks then search', async ({ page }) => {
  const { queries } = await start(page);
  await searchFor(page, 'absent');
  await expect(page.getByText('No matches', { exact: true })).toHaveCount(1);
  await expect(page.locator('.palette-body [role=status]')).toHaveText('No matches');
  await expect(page.locator('.palette-body [role=status]')).toBeVisible();
  await searchFor(page, '');
  const search = page.getByLabel('Search canvas');
  await search.press('ArrowUp');
  await expect(page.locator('[role=option][aria-selected=true]')).toHaveAccessibleName('Delta');
  await search.press('ArrowDown');
  await expect(page.locator('[role=option][aria-selected=true]')).toHaveAccessibleName('Alpha');
  await search.fill('Bravo');
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await page.getByLabel('Filter actions').fill('diagnostics');
  await page.keyboard.press('Control+/');
  await expect(search).toHaveValue('Bravo');
  await page.keyboard.press('Control+k');
  await expect(page.getByLabel('Filter actions')).toHaveValue('diagnostics');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await search.press('Shift+Enter');
  await page.locator('.peek .source-links button').click();
  await expect(page.locator('.peek')).toHaveCount(2);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  await expect(page.locator('.peek')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('.peek')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-slot=cluster]')).toContainText('Bravo');
  await expect(page.locator('.palette-trigger')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.center h2')).toHaveText('Alpha');
  expect(queries).not.toContain('diagnostics');
});

test('promotion follows the active slot, last close survives refresh', async ({ page }) => {
  await start(page);
  const titles = page.locator('.center h2');
  async function open(name: string, keys = 'Enter') {
    await searchFor(page, name);
    await page.getByLabel('Search canvas').press(keys);
  }
  await open('Delta');
  await expect(titles).toHaveText(['Delta']);
  await open('Alpha');
  await open('Bravo', 'Alt+Enter');
  await expect(titles).toHaveText(['Alpha', 'Bravo']);
  await titles.first().click();
  await open('Charlie');
  await expect(titles).toHaveText(['Charlie', 'Bravo']);
  await titles.last().click();
  await open('Delta');
  await expect(titles).toHaveText(['Charlie', 'Delta']);
  await page.keyboard.press('Escape');
  await expect(titles).toHaveText(['Charlie']);
  await page.keyboard.press('Escape');
  await expect(titles).toHaveCount(0);
  const refresh = page.waitForResponse('**/v2/actions/source_list');
  await action(page, 'Refresh library');
  await refresh;
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');
  await expect(titles).toHaveCount(0);
});

test('the status pill clears both card footers on narrow and wide canvases', async ({ page }) => {
  await start(page);
  await searchFor(page, 'Bravo');
  await page.getByLabel('Search canvas').press('Enter');
  await searchFor(page, 'Charlie');
  await page.getByLabel('Search canvas').press('Alt+Enter');
  const footers = page.locator('.center .card-meta');
  await expect(footers).toHaveCount(2);
  for (const [width, height] of [[1440, 900], [1024, 768], [390, 820]]) {
    await page.setViewportSize({ width, height });
    const pill = (await page.locator('.status-pill').boundingBox())!;
    await expect.poll(() => footers.evaluateAll(elements =>
      Math.max(...elements.map(element => element.getBoundingClientRect().bottom)))).toBeLessThan(pill.y);
  }
});

test('the circular close button follows within the corner and respects reduced motion', async ({ page }) => {
  await start(page);
  const frame = page.locator('.center');
  const close = frame.locator('.card-close');
  await frame.hover();
  const card = (await frame.boundingBox())!;
  const right = card.x + card.width;
  const rest = (await close.boundingBox())!;
  expect(rest.width).toBeCloseTo(30, 1);
  expect(rest.height).toBeCloseTo(30, 1);
  await page.mouse.move(right - 49, card.y + 48);
  await expect(close).toHaveCSS('pointer-events', 'auto');
  await expect.poll(async () => (await close.boundingBox())!.x).toBeLessThan(rest.x - 5);
  const moved = (await close.boundingBox())!;
  expect(moved.x).toBeGreaterThanOrEqual(right - 56);
  expect(moved.y).toBeGreaterThan(rest.y);
  expect(moved.y + moved.height).toBeLessThanOrEqual(card.y + 56);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(right - 42, card.y + 40);
  await expect.poll(() => close.boundingBox()).toEqual(rest);
});

test('the close corner yields to text selection, scrolling and links, then accepts a blank click', async ({ page }) => {
  await start(page);
  const frame = page.locator('.center');
  const close = frame.locator('.card-close');
  await expect(close).toHaveCSS('opacity', '0');
  const scroller = frame.locator('.card-scroll');
  // Keep native scrollbar hit targets out of both corner checks.
  await scroller.evaluate(el => { el.style.scrollbarWidth = 'none'; });
  await frame.hover(); // Wait for a stable position before measuring the hidden button.
  const box = (await close.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await expect(close).toHaveCSS('pointer-events', 'auto');
  // Align the first line with the button regardless of glyph width or line height.
  await scroller.evaluate((el, y) => {
    el.style.paddingRight = '6px';
    const text = el.querySelector<HTMLElement>('.protected')!;
    text.style.textAlign = 'right';
    const range = document.createRange();
    range.selectNodeContents(text.firstChild!);
    const first = range.getClientRects()[0]!;
    el.scrollTop += first.top + first.height / 2 - y;
  }, y);
  await expect(close).toHaveCSS('pointer-events', 'none');
  const line = await frame.locator('.protected').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el.firstChild!);
    const rect = range.getClientRects()[0]!;
    return { x: rect.right - 3, y: rect.top + rect.height / 2 };
  });
  expect(line.x).toBeGreaterThan(box.x);
  expect(line.x).toBeLessThan(box.x + box.width);
  expect(Math.abs(line.y - y)).toBeLessThan(1);
  await page.mouse.move(line.x, line.y);
  await expect(close).toHaveCSS('pointer-events', 'none');
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('.protected'), line)).toBe(true);
  await page.mouse.down();
  await page.mouse.move(line.x - 170, line.y, { steps: 14 });
  await page.mouse.move(x, y, { steps: 10 });
  await expect(close).toHaveCSS('pointer-events', 'none');
  await page.mouse.move(line.x - 90, line.y, { steps: 4 });
  await page.mouse.up();
  expect(await page.evaluate(() => document.getSelection()?.toString())).toContain('WW');
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await page.mouse.move(x - 90, y);
  await page.mouse.move(x, y);
  // A queued scroll notification can arrive after the last pointer move.
  await scroller.dispatchEvent('scroll');
  await expect(close).toHaveCSS('opacity', '1');
  await page.mouse.click(x, y);
  await expect(frame).toHaveCount(0);
  await searchFor(page, 'Bravo');
  await page.getByLabel('Search canvas').press('Enter');
  const link = frame.locator('.source-links button');
  // Cover only the left edge of the close button, away from the pointer.
  await link.evaluate(el => { el.style.cssText = 'position:absolute;right:28px;top:5px;height:28px'; });
  await page.mouse.move(x - 100, y);
  await page.mouse.move(x, y);
  await expect(close).toHaveCSS('pointer-events', 'none');
  await expect(close).toHaveCSS('opacity', '0');
  await link.evaluate(el => { el.style.right = '5px'; });
  await page.mouse.click(x, y);
  await expect(page.locator('.peek')).toContainText('Charlie');
  await page.keyboard.press('Escape');
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(frame).toHaveCount(0);
});

test('Quick Create validates drops, accepts paste and replays the exact lost text operation', async ({ page }) => {
  const { writes } = await start(page);
  await page.locator('.canvas-stage').evaluate(el => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['bad'], 'bad.bin'));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
  });
  await expect(page.getByRole('alert')).toContainText('PNG');
  await page.locator('.quick-create').evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['test'], 'one.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }));
  });
  await expect(page.locator('.quick-create')).toContainText('one.png');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Alt+n');
  await expect(page.getByLabel('Source text')).toBeFocused();
  await page.getByLabel('Source text').fill('Fresh note');
  await page.getByRole('button', { name: 'Save source' }).click();
  await page.getByRole('button', { name: 'Retry import' }).click();
  await expect(page.locator('.center h2')).toHaveText('Fresh note');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(JSON.parse(writes[0])).toMatchObject({ source_id: expect.stringMatching(/^quick-/),
    source_version: '1', base_revision: 0, text: 'Fresh note' });
});

test('a conflict refreshes the comparison and requires explicit replacement consent again', async ({ page }) => {
  const { items } = await start(page);
  const attempts: { base_revision: number; operation_id: string }[] = [];
  await page.route('**/v2/actions/import_text', route => {
    attempts.push(route.request().postDataJSON());
    const item = items[0];
    item.revision++;
    if (attempts.length === 1) {
      item.source_version = '2';
      return route.fulfill({ status: 409, json: {} });
    }
    item.text = 'Revised';
    return route.fulfill({ json: { entity_id: item.entity_id, revision: item.revision, status: 'ready' } });
  });
  await action(page, 'Quick Create');
  await page.getByLabel('Source text').fill('Revised');
  await page.getByText('Advanced', { exact: true }).click();
  await page.getByLabel('Source name').fill('Alpha');
  await page.getByLabel('Version', { exact: true }).fill('3');
  const consent = page.getByLabel('Replace this version');
  await consent.check();
  await page.getByRole('button', { name: 'Save source' }).click();
  await expect(page.locator('.quick-create')).toContainText('Current version 2 · Revision 2');
  await expect(consent).not.toBeChecked();
  const retry = page.getByRole('button', { name: 'Retry import' });
  await expect(retry).toBeDisabled();
  await consent.check();
  await retry.click();
  await expect(page.locator('.center .protected')).toHaveText('Revised');
  expect(attempts.map(attempt => attempt.base_revision)).toEqual([1, 2]);
  expect(attempts[0].operation_id).not.toBe(attempts[1].operation_id);
});

test('a failed background check retains the authorized snapshot and diagnostics copy only aggregates', async ({ page }) => {
  await start(page);
  await page.route('**/v2/actions/source_list', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.status-pill')).toHaveAccessibleName(/Sync failed/);
  await expect(page.locator('.center h2')).toHaveText('Alpha');
  await searchFor(page, 'personal draft');
  await action(page, 'Copy debug snapshot');
  await expect(page.getByText('Snapshot copied.')).toBeVisible();
  const snapshot = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  expect(Object.keys(snapshot).sort()).toEqual(['candidates', 'centers', 'layoutMs', 'masked', 'mode', 'online', 'topScore']);
  expect(snapshot.mode).toBe('search-cluster');
});
