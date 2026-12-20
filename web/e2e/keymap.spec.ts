import { expect, test, type Page } from '@playwright/test';
import { defaultKeymapConfig, defaultVerifierSpecs, verifyWorkspaceRecord } from '@activity-logger/core/workspace';
import { preview } from 'vite';
import { port } from './harness';
import { action, searchFor } from './palette';

let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });

async function start(page: Page, synced = true) {
  const auth = { authenticated: true, tenant_id: 'owner', allow_secret: false,
    expires_at: new Date(Date.now() + 600000).toISOString() };
  const items = ['River', 'Forest'].map(text => ({
    text, entity_id: crypto.randomUUID(), kind: 'text', status: 'ready', source_ids: [], revision: 1,
  }));
  const spec = { trait_name: '#verifier-spec', entity_id: crypto.randomUUID(), revision: 1,
    data: defaultVerifierSpecs['#keymap-config'], schema_version: 1, active_version: 1, diagnostics: [],
    schema_status: 'compatible', verifier_id: null, verifier_revision: null, link_revision: null };
  const profile = { ...spec, trait_name: '#keymap-config', entity_id: crypto.randomUUID(),
    data: structuredClone(defaultKeymapConfig), verifier_id: spec.entity_id, verifier_revision: 1, link_revision: 1 };
  const state = { profile, writes: 0, conflict: false };
  await page.routeWebSocket('**/v2/sync/ws', () => {});
  await page.route('**/v2/**', route => {
    const req = route.request();
    const url = new URL(req.url());
    const send = (json: unknown) => route.fulfill({ json });
    const input = req.postData() ? req.postDataJSON() : {};
    switch (url.pathname.split('/').at(-1)) {
      case 'session': return send(auth);
      case 'actions': return send({ actions: ['source_list', 'import_text',
        ...synced ? ['workspace_list', 'workspace_validate'] : []].map(name => ({ name })) });
      case 'source_list': return send({ items, next: null });
      case 'workspace_list': return send({ records: [spec, profile].filter(row => row.trait_name === input.kind),
        seq: profile.revision, next: null });
      case 'workspace_validate': return send(verifyWorkspaceRecord('#keymap-config', input.data, spec.data));
      case 'trait_put':
        expect(url.searchParams.get('sync')).toBe('1');
        if (state.conflict) { profile.revision++; state.conflict = false; }
        if (input.base_revision !== profile.revision) return route.fulfill({ status: 409, json: {} });
        profile.data = input.data;
        state.writes++;
        return send({ entity_id: profile.entity_id, trait_name: profile.trait_name, status: 'set',
          revision: ++profile.revision, schema_version: 1, is_secret: false, scope: 'global' });
      default: return send({ hits: [] });
    }
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await expect(page.locator('[data-ready=true]')).toBeVisible();
  return state;
}

const edit = (page: Page) => action(page, 'Keyboard Shortcuts');
const record = async (page: Page, ...keys: string[]) => {
  await page.getByRole('button', { name: 'Record Quick Create', exact: true }).click();
  for (const key of keys) await page.keyboard.press(key);
};

test('which-key follows focused cards, empty Canvas and Search, including invocation via Actions', async ({ page }) => {
  await start(page);
  const help = page.locator('.which-key');
  await page.keyboard.press('Shift+/');
  await expect(help).toContainText('Dismiss layer');
  await expect(help).not.toContainText('Peek');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await action(page, 'Keybinding Help (which-key)');
  await expect(help).toContainText('Quick Create');
  await expect(help).not.toContainText('Dismiss layer');
  await page.keyboard.press('Control+/');
  await expect(help).toHaveCount(0);
  await action(page, 'Keybinding Help (which-key)');
  await expect(help).toContainText('Peek');
  await expect(help).not.toContainText('Quick Create');
  await expect(help).not.toContainText('Open alongside');
  await page.keyboard.press('Shift+Enter');
  await expect(help).toHaveCount(0);
  await expect(page.locator('.peek')).toBeVisible();
});

test('editor rejects collisions and invalid when, persists a chord, then resets to defaults', async ({ page }) => {
  const state = await start(page);
  await edit(page);
  await record(page, 'Control+k');
  await expect(page.locator('.key-editor')).toContainText('OVERLAP');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await page.getByLabel('When Quick Create').fill('unknownKey');
  await expect(page.locator('.key-editor')).toContainText('UNKNOWN_CONTEXT');
  await expect(save).toBeDisabled();
  expect(state.writes).toBe(0);
  await page.getByLabel('When Quick Create').fill('canvas');
  await record(page, 'g', 'n');
  await save.click();
  await expect(page.locator('dialog')).toHaveCount(0);
  expect(state.writes).toBe(1);
  await page.reload();
  await expect(page.locator('.palette-trigger')).toBeVisible();
  await page.keyboard.press('g');
  await expect(page.locator('.which-key')).toContainText('Quick Create');
  await page.keyboard.press('n');
  await expect(page.getByLabel('Source text')).toBeVisible();
  await page.keyboard.press('Escape');
  await edit(page);
  await page.getByRole('button', { name: 'Reset Quick Create' }).click();
  await save.click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.keyboard.press('Alt+n');
  await expect(page.getByLabel('Source text')).toBeVisible();
});

test('debugger shows blocked candidates, ignores private typing and clears on close or mask', async ({ page }) => {
  await start(page);
  const debug = page.locator('.key-debugger');
  const toggle = () => action(page, 'Context & Key Debugger');
  await toggle();
  await page.keyboard.press('ArrowDown');
  await expect(debug).toContainText('result.next blocked by guard');
  await searchFor(page, '');
  await expect(debug).toContainText('paletteMode = search');
  await expect(debug).toContainText('editorFocused = true');
  const before = await debug.locator('li').count();
  await page.keyboard.type('secret-words');
  await expect(debug.locator('li')).toHaveCount(before);
  await page.keyboard.press('Escape');
  await debug.getByRole('button', { name: 'Copy redacted summary' }).click();
  const summary = await page.evaluate(() => navigator.clipboard.readText());
  expect(summary).not.toMatch(/secret|ArrowDown|River/);
  const close = debug.getByRole('button', { name: 'Close debugger' });
  const corner = await close.boundingBox();
  if (!corner) throw Error('Debugger close target is missing');
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await expect(close).toHaveAttribute('data-reveal', '');
  await close.click();
  await expect(debug).toHaveCount(0);
  await toggle();
  await expect(debug.locator('li')).toHaveCount(0);
  await action(page, 'Streamer Mode');
  await expect(debug).toHaveCount(0);
  await action(page, 'Streamer Mode');
  await toggle();
  await expect(debug.locator('li')).toHaveCount(0);
});

test('offline device draft survives reload, compares remote changes, and handles a second 409', async ({ page, context }) => {
  const state = await start(page);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await expect(page.locator('.status-pill')).toHaveAccessibleName(/Offline/);
  await edit(page);
  await record(page, 'Alt+j');
  await page.getByText('Save on this device').click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.status-pill')).toHaveAccessibleName(/Offline/);
  await edit(page);
  await expect(page.getByLabel('Record Quick Create')).toContainText('Alt+J');
  await page.keyboard.press('Escape');
  state.profile.revision++;
  state.profile.data.bindings[2].keys = ['Alt+M'];
  await context.setOffline(false);
  await expect(page.locator('.status-pill')).toHaveAccessibleName(/Synced/);
  await edit(page);
  await expect(page.locator('.key-editor')).toContainText('Conflict');
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  await expect(page.locator('.key-compare')).toContainText('Alt+M');
  expect(state.writes).toBe(0);
  const reapply = page.getByText('Reapply my changes');
  const publish = page.getByRole('button', { name: 'Publish' });
  await reapply.click();
  state.conflict = true;
  await publish.click();
  await expect(reapply).toBeVisible();
  await reapply.click();
  await publish.click();
  await expect(page.locator('dialog')).toHaveCount(0);
  expect(state.writes).toBe(1);
  expect(state.profile.data.bindings[2].keys).toEqual(['Alt+J']);
});

test('older Workers keep device-only edits across reload without provisioning', async ({ page }) => {
  const state = await start(page, false);
  await edit(page);
  await expect(page.locator('.key-editor')).toContainText('Workspace unavailable');
  await record(page, 'Alt+j');
  await page.getByText('Save on this device').click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.palette-trigger')).toBeVisible();
  await page.keyboard.press('Alt+j');
  await expect(page.getByLabel('Source text')).toBeVisible();
  expect(state.writes).toBe(0);
});
