import { test, expect } from '@playwright/test';
import { startGraphServers } from './t4-harness';

let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => {
  servers = await startGraphServers();
});
test.afterAll(async () => {
  await servers?.stop();
});

test('an anchored character survives two editors, restricted reads and reconnect', async ({
  page,
  browser,
  context,
}) => {
  await page.goto(servers.web + '/?text=1');
  await page.getByLabel('Owner code').fill(servers.code);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Create entity' }).click();
  const editors = page.locator('.ProseMirror');
  const first = editors.first(),
    second = editors.last();
  await expect(editors).toHaveCount(2);
  const id = await page.getByLabel('Entity').inputValue();
  const path = '/v2/text/' + id;
  await first.click();
  await page.keyboard.insertText('čćžšđΩ');
  await expect(second).toHaveText('čćžšđΩ');
  await second.focus();
  await page.keyboard.press('End');
  await page.keyboard.insertText('!');
  await expect(first).toHaveText('čćžšđΩ!');
  const secondary = page.getByTestId('editor-secondary');
  await secondary.getByRole('button', { name: 'Undo' }).click();
  await expect(first).toHaveText('čćžšđΩ');
  await secondary.getByRole('button', { name: 'Redo' }).click();
  await expect(first).toHaveText('čćžšđΩ!');
  await first.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.getByTestId('editor-primary').getByRole('button', { name: 'Promote #secret' }).click();
  const highlights = page.locator('.step0-span-secret');
  await expect(highlights).toHaveText(['Ω', 'Ω']);
  await second.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.insertText('x');
  await expect(first).toHaveText('čćžšđΩx!');
  await expect(highlights).toHaveText(['Ω', 'Ω']);
  const read = () => page.evaluate(async (path) => (await fetch(path)).json(), path);
  const committed = await read();
  expect(committed.plain_text).toBe('čćžšđΩx!');
  const peer = await browser.newPage();
  try {
    await peer.goto(servers.web);
    const safe = await peer.evaluate(
      async ({ path, code }) => {
        await fetch('/v2/session/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        return (await fetch(path)).json();
      },
      { path, code: servers.code },
    );
    expect(safe.plain_text).toBe('čćžšđ[REDACTED]x!');
    expect(JSON.stringify(safe)).not.toMatch(/Ω|anchor_json|snapshot_bytes|snapshotBytes/);
    const mode = page.getByRole('button', { name: 'Streamer Mode' });
    await mode.click();
    await expect(page.locator('body')).toContainText('[REDACTED]');
    await expect(page.locator('body')).not.toContainText('Ω');
    await mode.click();
    await expect(highlights).toHaveText(['Ω', 'Ω']);
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await context.setOffline(true);
    await first.focus();
    await page.keyboard.press('End');
    await page.keyboard.insertText('L');
    await expect(page.getByTestId('editor-primary')).toContainText('1 pending');
    await page.reload();
    // The lazy workspace must finish loading from the shell while still offline.
    await expect(page.getByRole('heading', { name: 'Live text' })).toBeVisible();
    await peer.evaluate(
      async ({ path, base_revision }) => {
        const response = await fetch(path + '/patch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            base_revision,
            start_utf16: 0,
            end_utf16: 0,
            text: 'R',
            operation_id: crypto.randomUUID(),
          }),
        });
        if (!response.ok) throw Error('Racing patch failed ' + response.status);
      },
      { path, base_revision: committed.revision },
    );
    await context.setOffline(false);
    await expect(editors).toHaveText(['RčćžšđΩx!L', 'RčćžšđΩx!L'], { timeout: 2000 });
    await expect(highlights).toHaveText(['Ω', 'Ω']);
    await expect.poll(async () => (await read()).plain_text).toBe('RčćžšđΩx!L');
  } finally {
    await peer.close();
  }
});

test('a transient bootstrap retries, 1009 preserves pending views, and text logout clears an open graph tab', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    const sockets: WebSocket[] = [];
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    };
    window.addEventListener('simulate-too-large', () => {
      sockets[0].dispatchEvent(new CloseEvent('close', { code: 1009 }));
    });
  });
  await page.goto(servers.web + '/?text=1');
  await page.getByLabel('Owner code').fill(servers.code);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Create entity' }).click();
  await expect(page.locator('.ProseMirror')).toHaveCount(2);
  await page.route('**/v2/sync?streamer_mode=0', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.reload();
  await expect(page.locator('.ProseMirror')).toHaveCount(2, { timeout: 2000 });
  const graph = await context.newPage();
  await graph.goto(servers.web + '/?sync=1');
  await expect(graph.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem('tenant:expiry:other:secondary', '[[123]]');
    window.dispatchEvent(new Event('simulate-too-large'));
  });
  await expect(page.getByRole('alert')).toContainText('512 KiB');
  expect(await page.evaluate(() => sessionStorage.getItem('tenant:expiry:other:secondary'))).toBe('[[123]]');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(graph.getByLabel('Owner code')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('tenant:expiry:other:secondary'))).toBeNull();
});

for (const status of [200, 401, 403]) {
  test('session restore purges raw edits without secret access, status ' + status, async ({ page }) => {
    await page.addInitScript(() => {
      for (const view of ['primary', 'secondary'])
        sessionStorage.setItem('tenant:expiry:entity:' + view, '[[123]]');
    });
    await page.route('**/v2/session', (route) => route.fulfill({ status, json: { allow_secret: false } }));
    await page.goto(servers.web + '/?text=1');
    await expect
      .poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('tenant:'))))
      .toEqual([]);
  });
}
