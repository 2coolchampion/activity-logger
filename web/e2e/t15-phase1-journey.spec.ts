import { expect, test } from '@playwright/test';
import { authorize, onlyText, registerClient } from '../../agent-access/test/query-worker.mjs';
import { startGraphServers } from './t4-harness';

let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => { servers = await startGraphServers({ oauth: true }); });
test.afterAll(async () => { await servers?.stop(); });

test('a pending Croatian edit and an OAuth agent patch converge without exposing the private character',
  async ({ page, context }) => {
    const cleanup: (() => Promise<void>)[] = [];
    const worker = { origin: servers.worker, ownerCode: servers.code };
    const agent = await authorize({ after: (close: () => Promise<void>) => cleanup.push(close) },
      worker, await registerClient(worker.origin), 'graph:read graph:write');
    try {
      const entity_id = onlyText(await agent.call('entity_create', { operation_id: crypto.randomUUID() })).entity_id;
      const insert = (text: string, base_revision: number) => agent.call('text_patch', {
        entity_id, operation_id: crypto.randomUUID(), start_utf16: 0, end_utf16: 0, base_revision, text,
      }).then(onlyText);
      await insert('Rule', 0);
      await page.goto(servers.web + '/?text=1');
      await page.getByLabel('Owner code').fill(servers.code);
      await page.getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByLabel('Entity').selectOption(entity_id);
      const editors = page.locator('.ProseMirror');
      await expect(editors).toHaveText(['Rule', 'Rule']);
      await editors.first().focus();
      await page.keyboard.press('End');
      await page.keyboard.insertText(' čćžšđΩ');
      await expect(editors.last()).toHaveText('Rule čćžšđΩ');
      await page.keyboard.press('Shift+ArrowLeft');
      const primary = page.getByTestId('editor-primary');
      await primary.getByRole('button', { name: 'Promote #secret' }).click();
      await expect(page.locator('.step0-span-secret')).toHaveText(['Ω', 'Ω']);
      async function read() {
        const result = await agent.call('text_read', { entity_id });
        expect(JSON.stringify(result)).not.toMatch(/Ω|snapshot_?bytes|anchor_?json|update_?bytes/i);
        return onlyText(result);
      }
      const accepted = await read();
      expect(accepted.plain_text).toBe('Rule čćžšđ[REDACTED]');
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await context.setOffline(true);
      await editors.first().focus();
      await page.keyboard.press('End');
      await page.keyboard.insertText('!');
      await expect(primary).toContainText('1 pending');
      expect((await page.reload())?.fromServiceWorker()).toBe(true);
      await expect(page.getByRole('heading', { name: 'Live text' })).toBeVisible();
      await insert('Agent: ', accepted.revision);
      await context.setOffline(false);
      const merged = 'Agent: Rule čćžšđΩ!';
      await expect(editors).toHaveText([merged, merged]);
      await expect.poll(async () => (await read()).plain_text).toBe('Agent: Rule čćžšđ[REDACTED]!');
      await page.getByRole('button', { name: 'Streamer Mode' }).click();
      await expect(page.locator('body')).toContainText('[REDACTED]');
      await expect(page.locator('body')).not.toContainText('Ω');
    } finally {
      for (const close of cleanup) await close();
    }
  });

test('offline Canvas keeps one canonical Span through Peek, preview and retirement', async ({ page, context }) => {
  await page.setViewportSize({ width: 2400, height: 1150 });
  await page.goto(servers.web + '/?canvas=1');
  const ready = page.locator('[data-ready=true]');
  await expect(ready).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  expect((await page.reload())?.fromServiceWorker()).toBe(true);
  await expect(ready).toBeVisible();
  const tile = (id: string) => page.locator(`[data-entity="${id}"]`);
  const card = (id: string) => tile(id).getByRole('button').first();
  const live = (id: string) => tile(id).locator('[data-transclusion=true]');
  const field = tile('field');
  const editor = field.locator('.ProseMirror');
  const key = (value: string) => page.keyboard.press(value);
  await editor.focus();
  await key('Meta+k');
  const search = page.getByLabel('Search canvas');
  await expect(search).toBeFocused();
  await search.fill('trait:project coast');
  await expect(page.locator('[data-slot=cluster]')).toHaveAttribute('data-entity', 'route');
  await search.fill('trait:project');
  await key('Tab');
  await expect(page.getByRole('heading', { name: /Last 7 Days/ })).toBeVisible();
  await key('Escape');
  await expect(editor).toBeFocused();

  const picker = field.locator('.candy-picker');
  await picker.locator('summary').click();
  await picker.getByRole('button', { name: 'Retro CRT' }).click();
  const sticker = picker.locator('summary .candy-sticker');
  await expect(sticker).toHaveAttribute('data-material', 'retro-crt');
  await picker.locator('summary').click();
  await editor.focus();
  await key('Control+Home');
  await page.keyboard.insertText('čćžšđ');
  await key('Shift+ArrowLeft');
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('đ');
  await field.getByRole('button', { name: 'Promote Span' }).click();
  const owned = field.locator('[data-owned-span]').filter({ hasText: 'đ' });
  await owned.getByRole('button', { name: 'Copy Span' }).click();
  const id = await owned.getAttribute('data-owned-span');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('đ');
  const views = ['route', 'light'];
  for (const view of views) {
    await card(view).focus();
    await key('Control+v');
    await expect(live(view)).toContainText('đ');
  }
  await card('counter').click();
  const input = tile('counter').getByLabel('checklist text');
  await input.focus();
  await key('Control+v');
  await expect(input).toHaveValue('đ');
  await tile('counter').getByRole('button', { name: /Peek source/ }).click();
  const peek = (depth: number) => page.locator(`[data-peek-depth="${depth}"]`);
  await peek(1).getByRole('button', { name: 'Peek', exact: true }).click();
  await peek(2).locator('.ProseMirror').focus();
  await key('Control+End');
  await page.keyboard.insertText(' rule');
  await expect(input).toHaveValue('đ rule');
  await expect(editor).toContainText('čćžšđ rule');
  for (const view of views) await expect(live(view)).toContainText('đ rule');
  await key('Escape');
  await expect(peek(2)).toHaveCount(0);
  await key('Escape');
  await expect(input).toBeFocused();

  // The local runner panel has its own fixture. Keep the Canvas open underneath.
  const panel = await context.newPage();
  await panel.goto(servers.web + '/?views=1');
  const status = panel.getByRole('status');
  await expect(status).toHaveText('0 of 2 Views changed');
  await expect(ready).toHaveAttribute('data-history-pending', 'false');
  const saved = () => context.storageState({ indexedDB: true });
  const before = await saved();
  await panel.getByLabel(/Codex Business/).check();
  await panel.getByRole('button', { name: 'Apply to preview' }).click();
  await expect(status).toHaveText('2 of 2 Views changed');
  await expect(panel.getByText('Codex Personal', { exact: true })).toHaveCount(2);
  await panel.getByRole('button', { name: 'Discard' }).click();
  await expect(status).toHaveText('0 of 2 Views changed');
  expect(await saved()).toEqual(before);
  await panel.close();
  await page.bringToFront();
  const mode = page.getByRole('button', { name: 'Streamer Mode' });
  await mode.click();
  await expect(page.locator('body')).toContainText('[REDACTED]');
  expect(await page.content()).not.toMatch(/JuniperQuay|CobaltOrchid|AmberVault/);
  await mode.click();
  await field.getByRole('button', { name: 'Retire Container' }).click();
  const dialog = page.getByRole('dialog', { name: 'Deletion Impact Check' });
  for (const title of ['North coast route', 'Light study', 'Frame counter']) await expect(dialog).toContainText(title);
  await dialog.getByRole('button', { name: 'Keep all standalone' }).click();
  await dialog.getByRole('button', { name: 'Confirm retirement' }).click();
  await expect(field).toHaveCount(0);
  await page.reload();
  await expect(ready).toBeVisible();
  await expect(field).toHaveCount(0);
  for (const view of views) {
    await expect(live(view)).toContainText('đ rule');
    await expect(live(view).getByRole('button').first()).toHaveAttribute('data-copy-entity', id!);
    await live(view).getByRole('button').first().click();
    await expect(peek(1).locator('.ProseMirror')).toHaveText('đ rule');
    await key('Escape');
  }
});
