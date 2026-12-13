import { expect, test } from '@playwright/test';
import { startGraphServers } from './t4-harness';

test('an authenticated Canvas shares context and handles remote focus and privacy changes', async ({ page }) => {
  const servers = await startGraphServers();
  try {
    await page.goto(servers.web + '/?canvas=1');
    const post = (path: string, input = {}) => page.evaluate(async ({ path, input }) => {
      const response = await fetch('/v2/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      if (!response.ok) throw Error(path + ' failed ' + response.status);
      return response.json();
    }, { path, input });
    await post('session/login', { code: servers.code, allow_secret: true });
    const read = () => post('actions/get_ui_context');
    expect((await read()).status).toBe('absent');
    await page.goto(servers.web + '/?canvas=1&presence=1');
    await page.bringToFront();
    await expect.poll(async () => (await read()).context?.focus).toEqual(['local:field']);
    await page.locator('.ProseMirror').click();
    await page.keyboard.press('Control+a');
    await expect.poll(async () => (await read()).context?.selection?.excerpt).toContain('JuniperQuay');
    const focus = (entity_ids: string[]) => post('actions/focus_ui_entities', { entity_ids });
    expect((await focus(['local:route','local:light'])).status).toBe('dispatched');
    await expect(page.locator('[data-slot=center]')).toHaveCount(2);
    await expect(page.locator('[data-slot=center][data-entity=route]')).toBeVisible();
    await page.getByRole('button', { name: 'Streamer Mode' }).click();
    await expect.poll(async () => (await read()).context?.streamer_mode).toBe(true);
    expect((await focus(['local:private'])).status).toBe('target_unavailable');
    await page.goto(servers.web + '/?canvas=1');
    await expect.poll(async () => (await read()).status).toBe('absent');
  } finally {
    await servers.stop();
  }
});
