import { expect, type Page } from '@playwright/test';
import { test } from './harness';

async function openRecent(page: Page, title: string) {
  await page.getByRole('region', { name: 'Recently Worked On' }).getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByLabel('Entity title')).toHaveValue(title);
}

test('create, write at revision zero, reload and clear text', async ({ app, page }) => {
  await page.goto(app.url);
  await page.getByRole('button', { name: 'New Entity' }).click();
  const title = page.getByLabel('Entity title');
  await title.fill('Field notes');
  await title.press('Enter');
  const text = page.getByLabel('Entity text');
  await text.fill('First observation');
  await expect.poll(() => app.store.listEntities()[0]).toMatchObject({
    title: 'Field notes', plain_text: 'First observation', revision: 1,
  });
  await page.reload();
  await openRecent(page, 'Field notes');
  await expect(text).toHaveValue('First observation');
  await text.fill('');
  await text.press('ControlOrMeta+s');
  await expect.poll(() => app.store.listEntities()[0]).toMatchObject({ plain_text: '', revision: 2 });
});

test('edit traits and keep the root on the resting canvas', async ({ app, page }) => {
  app.store.createEntity({ title: 'Module' });
  await page.goto(app.url);
  await openRecent(page, 'Module');
  await page.getByLabel('Trait key').fill('fileType');
  await page.getByLabel('Trait value').fill('js');
  await page.getByRole('button', { name: 'Add trait' }).click();
  const value = page.getByRole('textbox', { name: 'fileType' });
  await value.fill('ts');
  await value.press('Enter');
  const root = page.getByRole('button', { name: /Root Node/ });
  await root.click();
  await expect(root).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => app.store.listEntities()[0].traits).toEqual({ fileType: 'ts' });
  await page.reload();
  await page.getByRole('region', { name: 'Root Nodes' }).getByRole('button', { name: 'Module' }).click();
  await expect(value).toHaveValue('ts');
  await expect(root).toHaveAttribute('aria-pressed', 'true');
});

test('two parents share a child, navigate backlinks and reject a cycle', async ({ app, page }) => {
  for (const title of ['Alpha', 'Beta', 'Shared']) app.store.createEntity({ id: title, title });
  await page.goto(app.url);
  const picker = page.getByLabel('Link child');
  const child = page.getByRole('region', { name: 'Children' }).getByRole('button', { name: 'Shared' });
  await openRecent(page, 'Alpha');
  await picker.selectOption('Shared');
  await expect(child).toBeVisible();
  await page.reload();
  await openRecent(page, 'Beta');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: 'Link Existing Entity as Child' }).click();
  await expect(page.getByRole('dialog').getByRole('option', { name: 'Beta' })).toHaveCount(0);
  await page.getByRole('dialog').getByRole('option', { name: 'Shared' }).click();
  await child.click();
  const parents = page.getByRole('region', { name: 'Backlinks' });
  await expect(parents.getByRole('button', { name: 'Beta' })).toBeVisible();
  await parents.getByRole('button', { name: 'Alpha' }).click();
  await expect(page.getByLabel('Entity title')).toHaveValue('Alpha');
  await child.click();
  await expect(page.getByLabel('Entity title')).toHaveValue('Shared');
  const rejected = page.waitForResponse(r => r.url().endsWith('/api/edges') && r.status() === 409);
  await picker.selectOption('Alpha');
  await rejected;
  await expect(page.getByRole('alert')).toHaveText('Containment cycle');
  expect(app.store.getChildren('Shared')).toEqual([]);
});

test('browse a root, navigate breadcrumbs, and search text with FTS5', async ({ app, page }) => {
  const root = app.store.createEntity({ title: 'Projects', is_root: true, last_opened_at: 300, updated_at: 1 });
  const folder = app.store.createEntity({ title: 'Research', updated_at: 2 });
  const leaf = app.store.createEntity({ title: 'Notes', plain_text: 'quartz samples', updated_at: 3 });
  app.store.createEdge({ source_id: root.id, target_id: folder.id });
  app.store.createEdge({ source_id: folder.id, target_id: leaf.id });
  await page.goto(app.url);
  await expect(page.getByRole('region', { name: 'Root Nodes' })).toContainText('Projects');
  await page.keyboard.press('ControlOrMeta+/');
  const input = page.getByRole('combobox', { name: 'Search canvas' });
  const dialog = page.getByRole('dialog');
  const trail = dialog.getByRole('navigation');
  await expect(dialog.getByRole('heading', { name: 'Root Nodes' })).toBeVisible();
  await input.press('ArrowUp');
  await input.press('ArrowRight');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Browse children of Research' }).click();
  await expect(trail).toContainText('All / Projects / Research');
  await expect(dialog.getByRole('option')).toHaveText(/Notes/);
  await input.press('ArrowLeft');
  await expect(trail).toHaveText('All / Projects');
  await trail.getByRole('button', { name: 'All' }).click();
  await expect(trail).toHaveCount(0);
  await input.fill('quart');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await expect(dialog.getByRole('option')).toHaveAccessibleName('Notes');
  await input.press('Shift+Enter');
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+/');
  await input.fill('samples');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await input.press('Enter');
  await expect(page.getByLabel('Entity text')).toHaveValue('quartz samples');
});

test('editor shortcuts, nested peeks and the palette unwind one layer at a time', async ({ app, page }) => {
  const a = app.store.createEntity({ title: 'Active' });
  const b = app.store.createEntity({ title: 'Preview' });
  app.store.createEdge({ source_id: a.id, target_id: b.id });
  await page.goto(app.url);
  await openRecent(page, 'Active');
  const editor = page.getByLabel('Entity text');
  await editor.pressSequentially('k/?');
  await editor.press('ControlOrMeta+/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await editor.press('ControlOrMeta+z');
  await expect(editor).toHaveValue('');
  await editor.press('Control+y');
  await expect(editor).toHaveValue('k/?');
  await editor.press('Escape');
  await expect(editor).not.toBeFocused();
  await page.getByRole('region', { name: 'Children' }).getByRole('button', { name: 'Peek' }).click();
  const peek = page.locator('[data-peek-entity]:visible');
  await peek.getByRole('button', { name: 'Active' }).click();
  await expect(peek.getByRole('heading', { name: 'Active' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('option', { name: 'Keyboard Shortcuts' }).click();
  await expect(dialog.getByRole('button', { name: 'Back to Actions' })).toBeFocused();
  await expect(dialog).toContainText('Save text');
  await expect(dialog).toContainText('Close all peeks');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(peek.getByRole('heading', { name: 'Active' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(peek.getByRole('heading', { name: 'Preview' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);
  await expect(editor).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Recently Worked On' })).toBeVisible();
});

test('PNG attachment decodes, survives reload and can be removed', async ({ app, page }) => {
  const entity = app.store.createEntity({ title: 'Artwork' });
  await page.goto(app.url);
  await openRecent(page, 'Artwork');
  await page.getByLabel('Attach File').setInputFiles('public/icons/favicon-16.png');
  const image = page.getByRole('img', { name: 'favicon-16.png' });
  await expect(image).toHaveJSProperty('naturalWidth', 16);
  await page.reload();
  await openRecent(page, 'Artwork');
  await expect(image).toHaveJSProperty('naturalWidth', 16);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(image).toHaveCount(0);
  expect(app.store.getEntity(entity.id)?.blob).toBeNull();
});
