import { expect, test, type Page } from '@playwright/test';
import { startGraphServers } from './t4-harness';
import { action, searchFor } from './palette';
import { library } from './learning';

test.describe.configure({ retries: 0 });
let servers: Awaited<ReturnType<typeof startGraphServers>>;
test.beforeAll(async () => {
  servers = await startGraphServers();
});
test.afterAll(async () => {
  await servers?.stop();
});
const owner = 'Owner Feature Onboarding (This Sprint)';
const beginner = 'New User Onboarding';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const option = (page: Page, name: string) => page.getByRole('option', { name, exact: true });
const banner = (page: Page) => page.locator('.live-guide');
async function login(page: Page) {
  await page.goto(servers.web + '/');
  await page.getByLabel('Owner code').fill(servers.code);
  await button(page, 'Sign in').click();
  await action(page, 'Enable synced workspace');
  await button(page, 'Enable sync').click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 90000 });
}
async function begin(page: Page, title: string) {
  const row = await library(page, title);
  await row.getByText('Start (Saves Changes)').click();
  await expect(banner(page)).toContainText('Changes will be saved');
}
async function note(page: Page, name: string) {
  await action(page, 'Quick Create');
  await page.getByLabel('Source text').fill(name);
  await button(page, 'Save source').click();
  await expect(page.locator('.center').filter({ hasText: name })).toBeVisible();
}
async function graph(page: Page, title: string, text: string) {
  await expect(banner(page)).toContainText('Create Goal');
  await action(page, 'Create Goal');
  await page.getByLabel('Goal title').fill(title);
  await button(page, 'Create Goal').click();
  await expect(banner(page)).toContainText('Add to Workflow');
  await button(page, 'Add to Workflow').click();
  await option(page, text).click();
  await expect(banner(page)).toContainText('Quick Create, Condition');
  await button(page, 'Add to Workflow').click();
  await button(page, 'Quick Create').click();
  await button(page, 'Condition').click();
  await page.getByLabel('Condition title').fill('Raining');
  await button(page, 'Create Condition and add').click();
  await expect(banner(page)).toContainText('Connect to');
  await button(page, 'Connect to… from Raining').press('Enter');
  await option(page, text).click();
  await page.getByLabel('Label', { exact: true }).fill('Take this');
  await page.getByLabel('Condition (optional)').fill('if wet');
  await button(page, 'Save connector').click();
  await expect(page.locator('.goal-label')).toContainText('Take this');
}
async function persisted(page: Page, title: string, text: string) {
  await page.reload();
  await searchFor(page, title);
  await option(page, title).click();
  await expect(page.getByRole('article', { name: text, exact: true })).toHaveCount(1);
  await expect(page.locator('.goal-label')).toHaveCount(1);
  await expect(page.locator('.goal-label')).toContainText('if wet');
}
test('new user can exit after saving, resume, connect, Peek, open and reload', async ({ page }) => {
  test.setTimeout(220000);
  const receipts: string[] = [];
  page.on('response', (res) => {
    if (res.ok() && res.url().includes('/import_text')) receipts.push(res.url());
  });
  await login(page);
  await begin(page, beginner);
  await note(page, 'Blue umbrella');
  await expect(banner(page)).toContainText('Create Goal');
  await button(page, 'Stop onboarding').click();
  await page.reload();
  await searchFor(page, 'Blue umbrella');
  await expect(option(page, 'Blue umbrella')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await begin(page, beginner);
  await graph(page, 'Weather plan', 'Blue umbrella');
  await button(page, 'Back').click();
  await searchFor(page, 'Blue umbrella');
  await page.keyboard.press('Shift+Enter');
  await expect(banner(page)).toContainText('Dismiss Peek');
  await page.keyboard.press('Escape');
  await searchFor(page, 'Blue umbrella');
  await option(page, 'Blue umbrella').click();
  await expect(banner(page)).toContainText('Walkthrough complete');
  await persisted(page, 'Weather plan', 'Blue umbrella');
  expect(receipts).toHaveLength(1);
});
test('owner completes sprint including nested drill, inspection and a sandbox return', async ({ page }) => {
  test.setTimeout(240000);
  await login(page);
  await note(page, 'Second slot');
  await begin(page, owner);
  await action(page, 'Dark');
  await page.keyboard.press('Escape');
  await page.locator('.status-pill').click();
  await page.locator('.palette-trigger').click();
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await option(page, 'Quick Create').click();
  await page.getByLabel('Source text').fill('Rain boots');
  await button(page, 'Save source').click();
  await expect(banner(page)).toContainText('alongside');
  await searchFor(page, 'Second slot');
  await page.keyboard.press('Alt+Enter');
  await page.locator('.center').first().getByRole('heading').first().click();
  await expect(banner(page)).toContainText('upper right');
  await page.locator('.center').first().locator('.card-close').press('Enter');
  await searchFor(page, 'Rain boots');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await action(page, 'Keybinding Help (which-key)');
  await expect(banner(page)).toContainText('Keyboard Shortcuts');
  await action(page, 'Keyboard Shortcuts');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await action(page, 'Context & Key Debugger');
  const closeDebugger = button(page, 'Close debugger');
  const corner = await closeDebugger.boundingBox();
  if (!corner) throw Error('Debugger close target is missing');
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await expect(closeDebugger).toHaveAttribute('data-reveal', '');
  await closeDebugger.click();
  await graph(page, 'Walking kit', 'Rain boots');
  await button(page, 'Add to Workflow').click();
  await button(page, 'Quick Create').click();
  await button(page, 'Goal').click();
  await page.getByRole('dialog').getByLabel('Goal title').fill('Footwear');
  await button(page, 'Create Goal and add').click();
  await button(page, 'Drill into Footwear').click();
  await expect(banner(page)).toContainText('Use Back');
  await button(page, 'Back').click();
  await action(page, 'Inspect UI Element / Contextual Help');
  await page.locator('.status-pill').click();
  await page.locator('.component-card').getByText('Watch (Passive)').click();
  await expect(banner(page)).toContainText('Walkthrough complete');
  await expect(page.getByLabel('Goal title')).toHaveValue('Walking kit');
  await persisted(page, 'Walking kit', 'Rain boots');
});
