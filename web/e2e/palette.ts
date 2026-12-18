import { expect, type Page } from '@playwright/test';

export async function action(page: Page, name: string) {
  await expect(page.locator('.palette-trigger')).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.getByRole('option', { name, exact: true }).click();
}

export async function searchFor(page: Page, value: string) {
  if (!await page.getByLabel('Search canvas').isVisible())
    await page.getByRole('button', { name: 'Search or run an action' }).click();
  await page.getByLabel('Search canvas').fill(value);
}

export async function details(page: Page) {
  const panel = page.locator('.center .source-details');
  await expect(panel).toBeVisible();
  if (!await panel.evaluate(el => (el as HTMLDetailsElement).open)) await panel.locator('summary').first().click();
}
