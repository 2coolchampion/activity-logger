import { expect, test } from '@playwright/test';
import { preview } from 'vite';
import { port } from './harness';

let server: Awaited<ReturnType<typeof preview>>;
test.beforeAll(async () => {
  server = await preview({ preview: { host: '127.0.0.1', port: Number(await port()), strictPort: true } });
});
test.afterAll(async () => { await server?.close(); });
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 1150 });
  await page.goto(server.resolvedUrls!.local[0] + '?canvas=1');
  await expect(page.locator('[data-ready=true]')).toBeVisible();
});

test('nested inputs bind live and plain spans, restore focus and mask private content', async ({ page }) => {
  const field = page.locator('[data-entity=field]');
  const editor = field.locator('.ProseMirror');
  const counter = page.locator('[data-entity=counter]');
  await counter.locator(':scope > button').click();
  const live = counter.getByLabel('checklist text');
  await live.focus();
  await page.evaluate(() => navigator.clipboard.writeText('Outside text'));
  await page.keyboard.press('Control+v');
  await expect(live).toHaveValue('Outside text');

  const toggle = page.getByRole('button', { name: 'Streamer Mode' });
  await toggle.click();
  await expect(live).toHaveValue('');
  await expect(live).not.toBeEditable();
  await toggle.click();
  await expect(live).toHaveValue('Outside text');

  await editor.focus();
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 9; i++) await page.keyboard.press('Shift+ArrowRight');
  await field.getByRole('button', { name: 'Promote Span' }).click();
  await field.getByRole('button', { name: 'Copy Span' }).click();
  await live.focus();
  await page.keyboard.press('Control+v');
  await expect(live).toHaveValue('The first');
  await expect(live).toBeFocused();
  await counter.locator('summary').filter({ hasText: 'Outline' }).click();
  const plain = counter.getByLabel('outline text');
  await plain.focus();
  await page.keyboard.press('Control+Shift+v');
  await expect(plain).toHaveValue('The first');
  await live.fill('The last');
  await expect(editor).toContainText('The last ferry');
  await live.focus();
  await counter.getByRole('button', { name: /Peek source/ }).click();
  const peek = page.locator('[data-peek-depth="1"] .ProseMirror');
  await peek.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' evening');
  await expect(live).toHaveValue('The last evening');
  await expect(plain).toHaveValue('The first');
  await page.keyboard.press('Escape');
  await expect(live).toBeFocused();

  await field.locator('.hybrid-controls > .actions').getByText('Copy Entity').click();
  await live.focus();
  await page.keyboard.press('Control+v');
  await expect(live).toHaveValue(/JuniperQuay/);
  await page.getByRole('button', { name: 'Streamer Mode' }).click();
  await expect(live).not.toHaveValue(/JuniperQuay/);
  await expect(live).not.toBeEditable();
});

test('one silhouette, five finishes, spring return, reload and restricted preview', async ({ page }) => {
  const picker = page.locator('[data-entity=field] .candy-picker');
  const sticker = picker.locator('summary .candy-sticker');
  await picker.locator('summary').click();
  const input = picker.getByLabel('Sticker SVG');
  const apply = picker.getByRole('button', { name: 'Apply SVG' });
  for (const source of ['<svg onload="alert(1)"/>', '<svg><image href="https://example.org"/></svg>']) {
    await input.fill(source);
    await expect(apply).toBeDisabled();
  }
  const exact = '<svg viewBox="0 0 40 40"><path d="M0 0L40 20L0 40Z"/></svg>'.padEnd(8192);
  await input.fill(exact + ' ');
  await expect(picker.getByRole('alert')).toContainText('8192');
  await input.fill(exact);
  await apply.click();
  const img = sticker.locator('img');
  await expect(img).toHaveAttribute('src', /M0%200L40/);
  const shape = await img.getAttribute('src');
  for (const material of ['chrome-holo', 'matte-vinyl', 'frosted-glass', 'embossed-metal', 'retro-crt']) {
    await picker.locator('[role=group] [data-material="' + material + '"]').click();
    await expect(sticker).toHaveAttribute('data-material', material);
    await expect(img).toHaveAttribute('src', shape!);
  }
  await sticker.hover({ position: { x: 8, y: 10 } });
  await expect(sticker).toHaveAttribute('data-tracking', 'true');
  await page.mouse.down();
  await page.mouse.up();
  await expect(sticker).not.toHaveAttribute('data-tracking', 'true');
  await page.reload();
  await expect(sticker).toHaveAttribute('data-material', 'retro-crt');
  await expect(img).toHaveAttribute('src', shape!);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sticker.hover();
  await expect(sticker.locator('.candy-face')).toHaveCSS('transform', 'none');
  await page.getByRole('button', { name: 'Streamer Mode' }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.locator('[data-entity=field] header img')).not.toHaveAttribute('src', shape!);
});

test('two mounted Candy pickers share the custom SVG and material across tabs', async ({ page, context }) => {
  const other = await context.newPage();
  await other.setViewportSize({ width: 2400, height: 1150 });
  await other.goto(page.url());
  await expect(other.locator('[data-ready=true]')).toBeVisible();
  const selector = '[data-entity=field] .candy-picker';
  const first = page.locator(selector);
  const second = other.locator(selector);
  await first.locator('summary').click();
  await second.locator('summary').click();
  await first.getByLabel('Sticker SVG').fill('<svg viewBox="0 0 40 40"><path d="M0 0L40 20L0 40Z"/></svg>');
  await first.getByRole('button', { name: 'Apply SVG' }).click();
  await expect(second.locator('summary img')).toHaveAttribute('src', /M0%200L40/);
  await second.getByRole('button', { name: 'Retro CRT' }).click();
  for (const picker of [first, second]) {
    await expect(picker.locator('summary .candy-sticker')).toHaveAttribute('data-material', 'retro-crt');
    await expect(picker.locator('summary img')).toHaveAttribute('src', /M0%200L40/);
  }
  await other.reload();
  await expect(second.locator('summary .candy-sticker')).toHaveAttribute('data-material', 'retro-crt');
  await expect(second.locator('summary img')).toHaveAttribute('src', /M0%200L40/);
});
