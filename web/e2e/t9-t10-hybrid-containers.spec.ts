import { expect, test, type Locator, type Page } from '@playwright/test';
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

function canvas(page: Page) {
  const tile = (id: string) => page.locator(`[data-entity="${id}"]`);
  const card = (id: string) => tile(id).locator(':scope > button');
  const frame = (depth: number) => page.locator(`[data-peek-depth="${depth}"]`);
  const editor = (root: Locator) => root.locator('.ProseMirror');
  const live = (root: Locator) => root.locator('[data-transclusion=true]');
  const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true });
  async function promote(root: Locator, start: number, text: string) {
    const surface = editor(root);
    await expect(surface).toBeEditable();
    // All promoted ranges are in the first paragraph. Span decorations can
    // split its text nodes, so resolve both UTF-16 offsets before selecting.
    await surface.evaluate((el, [from, to]) => {
      el.focus();
      function point(offset: number): [Node, number] {
        const walker = document.createTreeWalker(el.querySelector('p')!, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const length = node.textContent!.length;
          if (offset <= length) return [node, offset];
          offset -= length;
        }
        throw new Error('Promotion range outside first paragraph');
      }
      document.getSelection()!.setBaseAndExtent(...point(from), ...point(to));
      // ProseMirror reports the new range to LocalEditor on selectionchange.
      return new Promise<void>(resolve => {
        document.addEventListener('selectionchange', () => resolve(), { once: true });
      });
    }, [start, start + text.length]);
    await expect(surface).toBeFocused();
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(text);
    await button(root, 'Promote Span').click();
    return root.locator('[data-owned-span]').filter({ hasText: text });
  }
  async function paste(target: Locator, plain = false) {
    await target.focus();
    await page.keyboard.press(plain ? 'Control+Shift+v' : 'Control+v');
  }
  return { tile, card, frame, editor, live, button, promote, paste };
}

test('T9 spatial paste, canonical and forked edits, recursive Peek, cycles and privacy', async ({ page }) => {
  const { tile, card, frame, editor, live, button, promote, paste } = canvas(page);
  const field = tile('field');
  const escape = () => page.keyboard.press('Escape');
  const span = await promote(field, 0, 'The first');
  await button(span, 'Copy Span').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('The first');
  await paste(card('route'));
  await expect(tile('route')).toHaveAttribute('data-slot', 'periphery');
  await expect(live(tile('route'))).toContainText('The first');
  await expect(live(field)).toHaveCount(0);
  await paste(editor(field));
  await paste(editor(field));
  await expect(live(field)).toHaveCount(2);
  await button(live(field).first(), 'Fork locally').click();
  await paste(editor(field), true);
  await expect(field.locator('[data-local-copy=true]')).toHaveCount(2);
  await card('light').click({ button: 'right' });
  await paste(editor(frame(1)));
  await expect(live(frame(1))).toContainText('The first');
  await escape();
  await card('counter').click();
  const pin = page.getByTestId('mini-app-paste-input');
  await paste(pin, true);
  await expect(tile('counter').locator('[data-local-copy=true]')).toContainText('The first');
  await paste(pin);
  await expect(pin).toHaveValue('The first');
  await editor(field).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Control+Shift+ArrowLeft');
  const selected = () => page.evaluate(() => document.getSelection()?.toString());
  const original = await selected();
  expect(original).toBeTruthy();
  await button(live(field), 'Edit canonical source').click();
  await button(frame(1), 'Peek').click();
  await editor(frame(2)).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' shared');
  await expect(editor(frame(1))).toContainText('The first shared');
  await expect(editor(field)).toContainText('The first shared ferry');
  for (const id of ['field', 'route', 'light', 'counter'])
    await expect(live(tile(id))).toContainText('The first shared');
  await expect(pin).toHaveValue('The first shared');
  await expect(field.locator('[data-local-copy=true]')).toHaveText([/The first(?! shared)/, /The first(?! shared)/]);
  await escape();
  await expect(frame(2)).toHaveCount(0);
  await button(frame(1), 'Peek owner').click();
  await frame(2).getByLabel('Peek breadcrumbs').locator('button').first().click();
  await expect(frame(2)).toHaveCount(0);
  await escape();
  await expect(editor(field)).toBeFocused();
  expect(await selected()).toBe(original);

  // Distinct children can reference each other's parents without recursion.
  await card('route').click({ button: 'right', position: { x: 12, y: 12 } });
  const child = await promote(frame(1), 0, 'Walk');
  await button(child, 'Copy Span').click();
  await escape();
  await paste(editor(field));
  await expect(live(field).last()).toContainText('Walk');

  await card('kit').click({ button: 'right' });
  await button(frame(1), 'Copy Entity').click();
  await escape();
  await paste(card('map'));
  await expect(live(tile('map'))).toContainText('Check the seals');
  await card('map').click({ button: 'right', position: { x: 12, y: 12 } });
  await button(frame(1).locator('.hybrid-controls > .actions'), 'Copy Entity').click();
  await escape();
  await paste(card('kit'));
  await expect(page.getByRole('alert')).toHaveText('recursive_container_cycle');
  await expect(page.locator('.canvas-stage svg, .canvas-stage line')).toHaveCount(0);

  await card('private').click({ button: 'right' });
  await button(frame(1), 'Copy Entity').click();
  await escape();
  await paste(editor(field));
  await expect(live(field).last()).toContainText('CobaltOrchid');
  await button(live(field).last(), 'Edit canonical source').click();
  for (const name of ['Streamer Mode', 'Narrow access']) {
    const toggle = page.getByRole('button', { name });
    await toggle.click();
    await expect(page.locator('[data-peek-stack]')).toHaveCount(0);
    await expect(page.locator('body')).toContainText('[REDACTED]');
    expect(await page.locator('body').innerHTML()).not.toMatch(/AmberVault|CobaltOrchid|JuniperQuay|="private"/);
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toContain('CobaltOrchid');
    await toggle.click();
    await button(live(field).last(), 'Edit canonical source').click();
  }
  await escape();
  await card('light').click({ button: 'right', position: { x: 12, y: 12 } });
  await button(frame(1), 'Promote to Center Focus').click();
  await expect(page.locator('[data-slot=center]')).toHaveCount(2);
  await expect(tile('light')).toHaveAttribute('data-slot', 'center');
});

test('T9 external text matching a copied Span stays ordinary editor text', async ({ page }) => {
  const { tile, card, frame, editor, live, button, promote, paste } = canvas(page);
  const span = await promote(tile('field'), 0, 'The first');
  await button(span, 'Copy Span').click();
  // Replace the clipboard outside the app, stripping the custom format.
  await page.evaluate(() => navigator.clipboard.writeText('The first'));
  await card('light').click({ button: 'right' });
  const surface = editor(frame(1));
  await surface.focus();
  await page.keyboard.press('Control+End');
  await paste(surface);
  await expect(surface).toContainText('twenty minutes.The first');
  await expect(live(frame(1))).toHaveCount(0);
  await expect(frame(1).locator('[data-local-copy=true]')).toHaveCount(0);
});

test('T10 inspect, cancel, reject stale impact and retire with mixed decisions', async ({ page }) => {
  const { tile, card, frame, editor, live, button, promote, paste } = canvas(page);
  const field = tile('field');
  const keep = await promote(field, 40, 'JuniperQuay');
  const id = await keep.getAttribute('data-owned-span');
  await button(keep, 'Copy Span').click();
  await paste(card('route'));
  await expect(live(tile('route'))).toContainText('JuniperQuay');
  const drop = await promote(field, 0, 'The first');
  await button(drop, 'Copy Span').click();
  await paste(card('light'));
  await expect(live(tile('light'))).toContainText('The first');
  await field.getByText('Backlinks', { exact: true }).click();
  await button(field, 'North coast route').click();
  await expect(frame(1)).toHaveAttribute('data-peek-entity', 'route');
  await page.keyboard.press('Escape');
  const dialog = page.getByRole('dialog');
  const retire = button(field, 'Retire Container');
  await retire.click();
  await button(dialog, 'Inspect references').first().click();
  await expect(frame(1)).toHaveAttribute('data-peek-entity', 'route');
  await page.keyboard.press('Escape');
  await button(dialog, 'Cancel').click();
  await expect(editor(field)).toContainText('wide lens');
  await expect(live(tile('route'))).toContainText('JuniperQuay');
  await retire.click();
  await button(dialog, 'Keep all standalone').click();
  await paste(card('kit'));
  await expect(live(tile('kit'))).toContainText('The first');
  const confirm = button(dialog, 'Confirm retirement');
  await confirm.click();
  await expect(dialog.locator('[data-stale-impact=true]')).toBeVisible();
  await expect(dialog).toContainText('Camera kit');
  await expect(confirm).toBeDisabled();
  await expect(editor(field)).toContainText('wide lens');
  await dialog.locator('fieldset').filter({ hasText: 'JuniperQuay' }).getByLabel('Keep standalone').check();
  await dialog.locator('fieldset').filter({ hasText: 'The first' }).getByLabel('Invalidate everywhere').check();
  await confirm.click();
  await expect(field).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('wide lens');
  await expect(live(tile('route')).locator('[data-copy-entity]')).toHaveAttribute('data-copy-entity', id!);
  await expect(live(tile('route'))).toContainText('JuniperQuay');
  for (const consumer of ['light', 'kit']) {
    await expect(live(tile(consumer))).toHaveCount(0);
    await expect(tile(consumer).locator('[data-invalidated=true]')).toBeVisible();
  }
  const toggle = page.getByRole('button', { name: 'Streamer Mode' });
  await toggle.click();
  expect(await page.locator('body').innerHTML()).not.toContain('JuniperQuay');
  await toggle.click();
  await expect(tile('light').locator('[data-invalidated=true]')).toBeVisible();
});

test('T9 live and plain widgets follow the Center and Peek carets through edits', async ({ page }) => {
  const { tile, card, frame, editor, paste } = canvas(page);
  await card('kit').focus();
  await page.keyboard.press('Control+c');
  for (const peek of [false, true]) {
    if (peek) await card('light').click({ button: 'right' });
    const root = peek ? frame(1) : tile('field');
    const surface = editor(root);
    await surface.focus();
    await page.keyboard.press('Control+Home');
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    await paste(surface);
    await paste(surface, true);
    const widgets = surface.locator('[data-attachment]');
    await expect(widgets).toHaveCount(2);
    await expect(widgets.first()).toHaveAttribute('aria-label', /↗ Check the seals/);
    await expect(widgets.last()).toHaveAttribute('aria-label', /Copy · Check the seals/);
    await expect(surface.locator('[data-offset="4"]')).toHaveCount(2);
    await page.keyboard.press('Control+Home');
    await page.keyboard.type('new ');
    await expect(surface.locator('[data-offset="8"]')).toHaveCount(2);
  }
});

test('T10 remote source edit expires confirmation and retirement survives both tabs reloading', async ({ page, context }) => {
  const { tile, button, editor } = canvas(page);
  const other = await context.newPage();
  await other.goto(page.url());
  const peer = canvas(other);
  const field = tile('field');
  await button(field, 'Retire Container').click();
  const dialog = page.getByRole('dialog');
  const confirm = button(dialog, 'Confirm retirement');
  await peer.editor(peer.tile('field')).focus();
  await other.keyboard.press('Control+End');
  await other.keyboard.insertText(' revised');
  await expect(editor(field)).toContainText('revised');
  await confirm.click();
  await expect(dialog.locator('[data-stale-impact=true]')).toBeVisible();
  await confirm.click();
  for (const tab of [page, other]) {
    await expect(canvas(tab).tile('field')).toHaveCount(0);
    await tab.reload();
    await expect(tab.locator('[data-ready=true]')).toBeVisible();
    await expect(canvas(tab).tile('field')).toHaveCount(0);
    await expect(tab.locator('body')).not.toContainText('wide lens');
  }
});
