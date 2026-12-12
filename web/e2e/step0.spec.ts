import { test, expect, type Page, type Locator } from '@playwright/test';
import { Client } from 'pg';
import { database, startServers, stopServers } from './harness';

let servers: Awaited<ReturnType<typeof startServers>>;
test.beforeAll(async () => { servers = await startServers(); });
test.afterAll(stopServers);

const ids = ['primary', 'secondary', 'peek'];
const surface = (page: Page, id = 'primary') => page.getByTestId('editor-' + id).locator('.ProseMirror');
async function open(page: Page) {
  const stream = crypto.randomUUID();
  await page.goto(servers.web + '/?step0=1&stream=' + stream);
  await expect(surface(page)).toBeEditable();
  return stream;
}
async function mount(page: Page, id: 'secondary' | 'peek') {
  await page.getByRole('button', { name: id === 'peek' ? 'Peek' : 'Second View', exact: true }).click();
  await expect(surface(page, id)).toBeEditable();
}
async function converged(page: Page, count: number, text: string) {
  await expect(page.locator('.ProseMirror')).toHaveCount(count);
  for (const id of ids.slice(0, count)) {
    await expect.poll(() => surface(page, id).locator('p').allTextContents()).toEqual(text.split('\n'));
  }
}
// Single paragraph selection in DOM UTF-16 units, even across decorated text nodes.
async function select(page: Page, id: string, start: number, end = start) {
  await surface(page, id).evaluate((el, [a, b]) => {
    el.focus();
    function point(n: number): [Node, number] {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent!.length;
        if (n <= length) return [node, n];
        n -= length;
      }
      throw new Error('Offset outside text');
    }
    document.getSelection()!.setBaseAndExtent(...point(a), ...point(b));
  }, [start, end]);
  await expect(page.getByTestId('selection-' + id)).toContainText('UTF-16 ' + start + '–' + end + ' ·');
}

// Deliver a paste to an unfocused peer without moving the browser IME focus.
async function paste(peer: Locator, text: string) {
  await peer.evaluate((el, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

test('flag, typing, clipboard, selection mapping and Peek focus restoration', async ({ page }) => {
  await page.goto(servers.web + '/?stream=' + crypto.randomUUID());
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  await page.getByRole('button', { name: 'Enable Step 0' }).click();
  await surface(page).click();
  await page.keyboard.type('abcd');
  await converged(page, 1, 'abcd');
  await mount(page, 'secondary');
  await select(page, 'secondary', 0);
  await select(page, 'primary', 1, 3);
  await paste(surface(page, 'secondary'), 'čćžšđ');
  await converged(page, 2, 'čćžšđabcd');
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('bc');
  await expect(page.getByTestId('selection-primary')).toContainText('UTF-16 6–8');
  await page.keyboard.type('X');
  await converged(page, 2, 'čćžšđaXd');
  await mount(page, 'peek');
  await expect(surface(page, 'peek')).toBeFocused();
  await page.keyboard.press('Control+End');
  await page.evaluate(() => navigator.clipboard.writeText(' ČĆŽŠĐ\n🚀'));
  await page.keyboard.press('Control+v');
  await converged(page, 3, 'čćžšđaXd ČĆŽŠĐ\n🚀');
  await page.getByRole('button', { name: 'Close Peek' }).click();
  await expect(surface(page)).toBeFocused();
  await page.keyboard.type('Y');
  await converged(page, 2, 'čćžšđaXYd ČĆŽŠĐ\n🚀');
});

for (const commit of [true, false]) {
  test('native IME ' + (commit ? 'commit' : 'cancel') + ' while receiving edits', async ({ page }) => {
    await open(page);
    await surface(page).click();
    await page.keyboard.type('ab');
    await mount(page, 'secondary');
    await select(page, 'secondary', 0);
    await select(page, 'primary', 2);
    const cdp = await page.context().newCDPSession(page);
    const compose = (text: string) => cdp.send('Input.imeSetComposition', {
      text, selectionStart: text.length, selectionEnd: text.length,
    });
    await compose('s');
    await compose('š');
    await expect(surface(page)).toHaveText('abš');
    await paste(surface(page, 'secondary'), 'R');
    await expect(page.getByTestId('status-primary')).toContainText('queued');
    await expect(surface(page)).toHaveText('abš');
    await expect(surface(page, 'secondary')).toHaveText('Rab');
    if (commit) await cdp.send('Input.insertText', { text: 'š' });
    else await compose('');
    const result = commit ? 'Rabš' : 'Rab';
    await converged(page, 2, result);
    await page.keyboard.type('!');
    await converged(page, 2, result + '!');
    await cdp.detach();
  });
}

for (const count of [1, 2, 3]) {
  test('independent undo and redo in ' + count + ' views', async ({ page }) => {
    await open(page);
    if (count >= 2) await mount(page, 'secondary');
    if (count === 3) await mount(page, 'peek');
    const letters = 'ABC'.slice(0, count);
    for (let i = 0; i < count; i++) {
      await surface(page, ids[i]).focus();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(letters[i]);
      await converged(page, count, letters.slice(0, i + 1));
    }
    for (let i = 0; i < count; i++) {
      if (!i) {
        await surface(page).focus();
        await page.keyboard.press('Control+z');
      } else await page.getByTestId('undo-' + ids[i]).click();
      await converged(page, count, letters.replace(letters[i], ''));
      const interleaved = !i && count > 1;
      if (interleaved) {
        await surface(page, 'secondary').focus();
        await page.keyboard.press('Control+End');
        await page.keyboard.type('!');
        await converged(page, count, letters.slice(1) + '!');
        await surface(page).focus();
      }
      if (!i) await page.keyboard.press(count === 1 ? 'Control+y' : 'Control+Shift+z');
      else await page.getByTestId('redo-' + ids[i]).click();
      if (interleaved) {
        await converged(page, count, letters + '!');
        await page.getByTestId('undo-secondary').click();
      }
      await converged(page, count, letters);
    }
  });
}

test('one-scalar spans, concurrent boundary edits, SQL rebuild and scoped JSON', async ({ page, request }) => {
  const stream = await open(page);
  const base = servers.worker + '/v1/step0/streams/' + stream;
  const owner = { 'X-Step0-Owner-Token': 'step0-local-owner-token' };
  const read = async (scope: string, headers = {}) => {
    const response = await request.get(base + '/projection?scope=' + scope, { headers });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  expect(await read('graph:read')).toEqual({ revision: 0, plainText: '', spans: [] });
  await surface(page).click();
  await page.keyboard.insertText('e\u0301č🚀z');
  await converged(page, 1, 'e\u0301č🚀z');
  await mount(page, 'secondary');
  await mount(page, 'peek');
  for (const [start, end] of [[3, 5], [2, 3], [1, 2]]) {
    await select(page, 'primary', start, end);
    await page.getByTestId(start === 2 ? 'promote-secret-primary' : 'promote-primary').click();
  }
  async function highlights() {
    for (const id of ids) {
      const editor = surface(page, id);
      await expect(editor.locator('.step0-span[data-span-id]')).toHaveText(['\u0301', 'č', '🚀']);
      await expect(editor.locator('.step0-span-secret[data-span-secret=true]')).toHaveText('č');
    }
  }
  await highlights();
  await select(page, 'secondary', 2);
  await select(page, 'peek', 3);
  // Both peers act on the same version before the browser can deliver either echo.
  await page.evaluate(() => {
    for (const [id, value] of [['secondary', 'L'], ['peek', 'R']]) {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      document.querySelector('[data-testid=editor-' + id + '] .ProseMirror')!
        .dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }
  });
  await converged(page, 3, 'e\u0301LčR🚀z');
  await highlights();
  await select(page, 'primary', 7);
  await page.keyboard.type('!');
  const intact = 'e\u0301LčR🚀!z';
  await converged(page, 3, intact);
  await highlights();
  await page.getByRole('button', { name: /Authorized Projection/ }).click();
  const output = page.getByTestId('projection');
  await expect(output).toContainText(intact);
  const full = JSON.parse((await output.textContent())!);
  const span = (index: number, start: number, end: number, secret = false) => ({
    spanId: full.spans[index].spanId, isSecret: secret, label: secret ? '#secret' : '',
    startUtf16: start, endUtf16: end, startUnicode: start, endUnicode: end - (index === 2 ? 1 : 0),
  });
  // Exact keys also exclude binary snapshots, anchors and cursor metadata.
  expect(full).toEqual({ revision: 7, plainText: intact, spans: [
    span(0, 1, 2), span(1, 3, 4, true), span(2, 5, 7),
  ] });
  const restricted = { revision: 7, redacted: true, plainText: 'e\u0301L[REDACTED]R🚀!z', spans: [
    span(0, 1, 2), { ...span(1, 3, 13, true), label: '' }, span(2, 14, 16),
  ] };
  await page.getByRole('button', { name: /Restricted Projection/ }).click();
  await expect(output).toContainText('[REDACTED]');
  expect(JSON.parse((await output.textContent())!)).toEqual(restricted);
  expect(await read('graph:read-secret')).toEqual(restricted);
  expect(await read('graph:read', owner)).toEqual(restricted);

  const db = new Client({ connectionString: database });
  await db.connect();
  try {
    const rows = async () => (await db.query(
      `SELECT t.plain_text, t.revision, s.* FROM step0_text_streams t
       JOIN step0_text_spans s USING (stream_id) WHERE t.stream_id=$1 ORDER BY sort_order`, [stream])).rows;
    const before = await rows();
    expect(before).toHaveLength(3);
    expect(before[0].plain_text).toBe(intact);
    // A public label probe distinguishes SQL reads from an in-memory projection.
    await db.query("UPDATE step0_text_spans SET label='probe' WHERE stream_id=$1 AND sort_order=0", [stream]);
    expect((await read('graph:read-secret', owner)).spans[0].label).toBe('probe');
    await page.getByRole('button', { name: 'Trigger Server Reload' }).click();
    await expect(output).toContainText('snapshotBytes');
    expect(await rows()).toEqual(before);
    expect(await read('graph:read-secret', owner)).toEqual(full);
    expect(await read('graph:read')).toEqual(restricted);
    const promote = await request.post(base + '/promote', { headers: owner,
      data: { baseRevision: 6, startUtf16: 0, endUtf16: 1, spanId: 'stale' } });
    expect(promote.status()).toBe(409);
    await page.reload();
    await expect(surface(page)).toHaveText(intact);
    await mount(page, 'secondary');
    await mount(page, 'peek');
    await converged(page, 3, intact);
    await highlights();
    expect(await rows()).toEqual(before);
  } finally { await db.end(); }
});
