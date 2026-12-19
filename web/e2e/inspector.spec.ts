import { expect, test } from '@playwright/test';
import { learningWorkspace } from './learning';
import { action, searchFor } from './palette';
const start = learningWorkspace();
const inspect = 'Inspect UI Element / Contextual Help';
test('swallows status activation, explains dot colors and toggles contextual counts', async ({ page }) => {
  await start(page);
  await action(page, inspect);
  const pill = page.locator('.status-pill');
  await pill.hover();
  await expect(page.locator('.inspect-tools')).toContainText('status.pill');
  await pill.click();
  await expect(pill).toHaveAttribute('aria-expanded', 'false');
  const card = page.getByRole('dialog', { name: 'Component Card' });
  for (const text of ['Green dot', 'Red dot', 'Streamer Mode', 'Narrow access', 'Status and privacy'])
    await expect(card).toContainText(text);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await action(page, 'Contextual Help Bubbles');
  await expect(page.getByLabel('status.pill · 1 lessons')).toBeVisible();
  await action(page, 'Contextual Help Bubbles');
  await expect(page.locator('.lesson-count')).toHaveCount(0);
});
test('drills between portal results and individual matches without opening them', async ({ page }) => {
  await start(page);
  await searchFor(page, 'River');
  await action(page, inspect);
  const result = page.getByRole('option', { name: 'River' });
  await result.hover();
  const trail = page.locator('.inspect-tools');
  await expect(trail).toContainText('search.result');
  await page.keyboard.press('ArrowLeft');
  await expect(trail.getByText('search.results', { exact: true })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const card = page.locator('.component-card');
  await expect(card).toContainText('Peek a search result');
  await expect(card).not.toContainText('Move through results');
  await expect(card).not.toContainText('Mouseless navigation');
  await card
    .getByRole('article')
    .filter({ hasText: 'Open two notes side-by-side' })
    .getByText('Practice (Active)')
    .click();
  await page.keyboard.press('Escape');
  await expect(result).toBeVisible();
});
