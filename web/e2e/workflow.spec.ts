import { expect, test, type Page } from '@playwright/test';
import { startGraphServers } from './t4-harness';
import { action, searchFor } from './palette';

test.describe.configure({ retries: 0 });
let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => { servers = await startGraphServers(); });
test.afterAll(async () => { await servers?.stop(); });

async function noManualExecution(page: Page) {
  await expect(page.getByLabel(/\b(?:Entity|Source|Sensor|Policy|View|Playbook|Goal|Member) ID\b/i)).toHaveCount(0);
  await expect(page.getByText(/Playbook|Runner|Shadow preview|Refresh Sensor|Hypothetical quota/i)).toHaveCount(0);
}

test('Workflows share one Jacket, keep scoped edits across reload and unlink independently', async ({ page }) => {
  test.setTimeout(180000);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const option = (name: string) => page.getByRole('option', { name, exact: true });
  const card = (name: string) => page.getByRole('article', { name, exact: true });
  const title = page.getByLabel('Goal title', { exact: true });
  const ready = () => expect(button('Add to Workflow')).toBeEnabled();
  const create = async (name: string) => {
    await action(page, 'Quick Create');
    await noManualExecution(page);
    await button('Goal').click();
    await title.fill(name);
    await button('Create Goal').click();
    await ready();
    await expect(title).toHaveValue(name);
  };
  const open = async (name: string) => {
    await searchFor(page, name);
    await expect(page.getByRole('heading', { name: 'Goals', exact: true })).toBeVisible();
    await option(name).click();
    await expect(title).toHaveValue(name);
  };
  const add = async (name: string) => {
    await button('Add to Workflow').click();
    await searchFor(page, name);
    await option(name).click();
    await expect(card(name)).toBeVisible();
    await ready();
  };
  const inline = async (kind: 'Note' | 'Goal' | 'Condition', name: string) => {
    await button('Add to Workflow').click();
    await button('Quick Create').click();
    await noManualExecution(page);
    if (kind !== 'Note') await button(kind).click();
    await page.getByRole('dialog').getByLabel(kind === 'Note' ? 'Source text' : kind + ' title').fill(name);
    await button('Create ' + kind + ' and add').click();
    await expect(card(name)).toBeVisible();
    await ready();
  };
  const connector = async (label: string, condition: string) => {
    await page.getByLabel('Label', { exact: true }).fill(label);
    await page.getByLabel('Condition (optional)').fill(condition);
    await button('Save connector').click();
    await expect(page.locator('.goal-label')).toContainText(condition);
    await ready();
  };
  const back = async () => {
    await button('Back').click();
    await expect(page.locator('.canvas-stage')).toBeVisible();
  };
  const writes: string[] = [];
  page.on('request', req => {
    if (req.url().includes('/edge_update')) writes.push(req.postDataJSON().relation_type);
  });
  await page.goto(servers.web + '/');
  await page.getByLabel('Owner code').fill(servers.code);
  await expect(page.getByLabel(/Allow automation execution/)).not.toBeChecked();
  await noManualExecution(page);
  await button('Sign in').click();
  await action(page, 'Enable synced workspace');
  await button('Enable sync').click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 30000 });

  await create('Road Trip');
  await inline('Condition', 'Packing time');
  await inline('Note', 'Jacket');
  const jacket = card('Jacket');
  const uuid = await jacket.getAttribute('data-member');
  expect(uuid).toBeTruthy();
  await button('Connect to… from Packing time').press('Enter');
  await option('Jacket').click();
  await connector('Collect', 'if gas tank is low');
  await button('Peek Jacket').press('Enter');
  await expect(page.locator('.peek')).toContainText('Jacket');
  await page.keyboard.press('Escape');
  await expect(jacket).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(jacket).toHaveAttribute('data-selected', 'false');

  const box = (await button('Move Jacket').boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(jacket).toHaveCSS('left', '416px');
  expect(writes).toEqual([]);
  await page.mouse.move(box.x + 8, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 28, { steps: 8 });
  await page.mouse.up();
  await ready();
  await expect(jacket).toHaveCSS('left', '508px');
  expect(writes).toEqual(['goal_member']);
  await title.fill('Long Road Trip');
  await title.press('Enter');
  await ready();
  await expect(title).toHaveValue('Long Road Trip');
  await inline('Goal', 'Weekend');
  await button('Peek Weekend').dblclick();
  await expect(title).toHaveValue('Weekend');
  await expect(page.locator('.peek')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Goal breadcrumbs' }).getByText('Long Road Trip').click();
  await expect(title).toHaveValue('Long Road Trip');
  await button('Drill into Weekend').click();
  await button('Back').click();
  await expect(title).toHaveValue('Long Road Trip');
  await back();

  await create('Cold Weather');
  await add('Packing time');
  await add('Jacket');
  await expect(jacket).toHaveAttribute('data-member', uuid!);
  await expect(jacket).toHaveCSS('left', '416px');
  await button('Move Jacket').press('ArrowRight');
  await ready();
  await expect(jacket).toHaveCSS('left', '424px');
  await button('Connect to… from Packing time').dragTo(jacket);
  await connector('Pack', 'if weather is warm');
  await page.locator('.goal-label').click();
  await connector('Pack first', 'if weather is warm');
  await page.reload();
  await open('Long Road Trip');
  await expect(jacket).toHaveCSS('left', '508px');
  await expect(page.locator('.goal-label')).toContainText('if gas tank is low');
  await button('Remove Jacket').click();
  await button('Unlink and remove').click();
  await expect(jacket).toHaveCount(0);
  await expect(page.locator('.goal-label')).toHaveCount(0);
  await ready();
  await back();
  await open('Cold Weather');
  await expect(jacket).toHaveAttribute('data-member', uuid!);
  await expect(jacket).toHaveCSS('left', '424px');
  await expect(page.locator('.goal-label')).toHaveText('Pack firstif weather is warm');
  await page.context().setOffline(true);
  await expect(page.locator('.workflow [role=status]')).toHaveText('Read only');
  await expect(button('Move Jacket')).toHaveCount(0);
  await expect(page.locator('.goal-label')).toContainText('if weather is warm');
  await page.keyboard.press('Control+k');
  await noManualExecution(page);
  await option('Streamer Mode').click();
  await expect(page.locator('.workflow')).toHaveCount(0);
  await searchFor(page, 'Cold Weather');
  await expect(option('Cold Weather')).toHaveCount(0);
});
