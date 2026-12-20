import { action, searchFor, details } from './palette';
import { expect, test } from '@playwright/test';
import { startGraphServers } from './t4-harness';

test.describe.configure({ retries: 0 });
let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => { servers = await startGraphServers(); });
test.afterAll(async () => { await servers?.stop(); });

test('Canvas imports ordered chat turns, persists Memory Icon and retrieves the matching turn', async ({ page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const turns = [
    { id: 'question', role: 'user', text: 'Where do we meet?' },
    { id: 'answer', role: 'assistant', text: 'Meet at the boathouse.' },
  ];
  await page.goto(servers.web + '/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Sign in to open your workspace.');
  await page.getByLabel('Owner code').fill(servers.code);
  await expect(page.getByLabel(/Allow automation execution/)).not.toBeChecked();
  await expect(page.getByLabel(/Manage Memory Icon/)).not.toBeChecked();
  await button('Sign in').click();
  await expect(page.locator('.palette-trigger')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('option', { name: /Runner|Playbook/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await action(page, 'Memory Icon settings');
  await expect(page.getByText('No Memory Icon policy configured.')).toBeVisible();
  await expect(page.getByText('Set Memory Icon policy')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await action(page, 'Quick Create');
  await page.getByText('Advanced', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Source type' }).click();
  await page.getByRole('option', { name: 'Conversation' }).click();
  await page.getByLabel('Source name').fill('River trip');
  await page.getByLabel(/Ordered turns/).fill(JSON.stringify(turns));
  const imported = page.waitForResponse('**/v2/actions/import_chat');
  await button('Save source').click();
  const receipt = await imported;
  expect(receipt.ok()).toBe(true);
  const { entity_id, revision } = await receipt.json();
  await expect(page.locator('.center .source-links button')).toHaveText(
    turns.map(turn => 'turn · ' + turn.role + ' · ' + turn.text),
  );

  await details(page);
  await page.getByText('Customize Memory Icon · Unlocked').click();
  await button('project').click();
  await expect(page.locator('.center .source-details')).toContainText('Customize Memory Icon · Locked');
  await details(page);
  await expect(page.getByText('Customize Memory Icon · Locked')).toBeVisible();

  const listed = page.waitForResponse('**/v2/actions/source_list');
  await page.reload();
  const { items } = await (await listed).json();
  expect(items).toContainEqual(expect.objectContaining({
    entity_id, revision: revision + 1, kind: 'conversation', source_id: 'River trip',
    candy: expect.objectContaining({ catalog: 'project', locked: true }),
  }));

  // Canvas can also find the turn locally. Require the Worker to return its parent link.
  await expect(page.locator('.status-pill')).toHaveAccessibleName('Synced · Online');
  const searched = page.waitForResponse('**/v2/actions/hybrid_search');
  const search = page.getByLabel('Search canvas');
  await searchFor(page, '#turn boathouse');
  const { hits } = await (await searched).json();
  expect(hits).toMatchObject([{ kind: 'turn', source_ids: [entity_id], snippet: turns[1].text }]);
  await expect(page.locator('[data-slot=cluster]')).toContainText(turns[1].text);
  await search.press('Shift+Enter');
  await expect(page.locator('.peek')).toContainText(turns[1].text);
  await expect(page.locator('.peek .source-links button')).toHaveText('conversation · River trip');
});
