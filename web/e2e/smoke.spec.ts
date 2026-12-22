import { expect, test } from '@playwright/test';
import { serveDist } from './harness';

test('built app shell loads without errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const { server, url } = await serveDist();
  try {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Activity Logger' })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    server.close();
  }
});
