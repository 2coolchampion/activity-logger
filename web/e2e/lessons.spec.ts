import { defaultVerifierSpecs } from '@activity-logger/core/workspace';
import { lessons } from '../src/learn/seeds';
import { expect, test, type Page } from '@playwright/test';
import { learningWorkspace, library } from './learning';
import { action, searchFor } from './palette';
const start = learningWorkspace();
async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const cache = await new Promise<unknown>((resolve, reject) => {
      const open = indexedDB.open('activity-graph');
      open.onsuccess = () => {
        const req = open.result.transaction('session').objectStore('session').getAll();
        req.onsuccess = () => {
          resolve(req.result);
          open.result.close();
        };
        req.onerror = () => reject(req.error);
      };
    });
    return {
      cache,
      local: { ...localStorage },
      session: { ...sessionStorage },
      theme: document.documentElement.dataset.theme,
      query: document.querySelector('.palette-trigger span')?.textContent,
      scroll: document.querySelector('.canvas-stage')?.scrollTop,
      slots: [...document.querySelectorAll<HTMLElement>('.center,.peek')].map((el) => ({
        ...el.dataset,
        scroll: el.scrollTop,
      })),
    };
  });
}
test('directory groups, live shortcut filtering, reduced motion Watch and exact rewind', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => Object.defineProperty(window, 'speechSynthesis', { value: undefined }));
  await start(page);
  await searchFor(page, 'Forest');
  await page.keyboard.press('Shift+Enter');
  await expect(page.locator('.peek')).toBeVisible();
  const before = await snapshot(page);
  await action(page, 'Feature List / Changelog');
  await expect(page.getByRole('heading', { name: 'Search Bar' })).toBeVisible();
  await page.getByRole('button', { name: 'By user flow' }).click();
  await expect(page.getByText('Start (Saves Changes)')).toHaveCount(2);
  await page.getByLabel('Find a lesson').fill('Shift+Enter');
  await expect(page.getByText('Mouseless navigation', { exact: true })).toBeVisible();
  await page.getByLabel('Find a lesson').fill('Bilingual');
  await page.getByText('Watch (Passive)').click();
  const host = page.locator('.demo-host');
  await expect(host.locator('.ghost-cursor')).toHaveCSS('animation-name', 'none');
  await host.getByText('Voice tutor').click();
  await expect(host).toContainText('Voice unavailable');
  await host.getByText('Pause').click();
  await host.getByText('Resume').click();
  await host.getByText('Skip').click();
  await expect(host.getByRole('combobox')).toHaveValue('#voice boat');
  await expect(host).toHaveCount(0);
  expect(await snapshot(page)).toEqual(before);
});
test('find and practice opening two notes side-by-side', async ({ page }) => {
  await start(page);
  const row = await library(page, 'Open two notes side-by-side');
  for (const term of ['side-by-side', 'two notes', 'alongside', 'Alt+Enter']) {
    await page.getByLabel('Find a lesson').fill(term);
    await expect(row).toBeVisible();
  }
  await expect(row.getByText('Watch (Passive)')).toBeEnabled();
  await row.getByText('Practice (Active)').click();
  const host = page.locator('.demo-host');
  await host.getByRole('option', { selected: true }).getByText('Open alongside').click();
  await expect(host.locator('.center')).toHaveCount(2);
  await expect(host).toContainText('Practice · 2 / 2');
  await host.getByRole('button', { name: 'Itinerary', exact: true }).click();
  await expect(host).toHaveCount(0);
});
test('only trusted target fills the sample, Escape restores the live view', async ({ page }) => {
  await start(page);
  const before = await snapshot(page);
  const row = await library(page, 'Quick Create a note');
  await row.getByText('Practice (Active)').click();
  const host = page.locator('.demo-host');
  await host.locator('.status-pill').click();
  await expect(host.getByLabel('Source text')).toHaveValue('');
  await host.getByLabel('Source text').click();
  await expect(host.getByLabel('Source text')).toHaveValue('Pack a jacket');
  await page.keyboard.press('Escape');
  await expect(host).toHaveCount(0);
  expect(await snapshot(page)).toEqual(before);
});
test('guided keys, recall, no storage writes or requests, always possible to stop', async ({ page }) => {
  await start(page);
  const row = await library(page, 'Mouseless navigation');
  const before = await snapshot(page);
  const requests: string[] = [];
  page.on('request', (req) => requests.push(req.url()));
  await page.evaluate(() => {
    for (const obj of [Storage.prototype, IDBObjectStore.prototype, Clipboard.prototype]) {
      for (const k of ['setItem', 'removeItem', 'clear', 'put', 'add', 'delete', 'write', 'writeText']) {
        if (k in obj) Object.defineProperty(obj, k, { value: () => console.error('unexpected write ' + k) });
      }
    }
  });
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await row.getByText('Practice (Active)').click();
  const host = page.locator('.demo-host');
  await page.keyboard.press('Enter');
  await expect(host.locator('kbd')).toHaveText(['Shift+Enter', 'Esc', 'Esc']);
  for (let i = 0; i < 2; i++) {
    await expect(host.getByRole('combobox')).toHaveValue('#voice boat');
    if (i) {
      await expect(host).toHaveAttribute('data-phase', 'retrieval');
      await expect(host.locator('kbd,.ghost-cursor,.inspection-box')).toHaveCount(0);
    }
    await page.keyboard.press('Shift+Enter');
    await expect(host.getByLabel('Close Peek')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(host.getByLabel('Close Peek')).toHaveCount(0);
    await page.keyboard.press('Escape');
  }
  await expect(host).toHaveCount(0);
  expect(await snapshot(page)).toEqual(before);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
  await expect(page.getByLabel('Find a lesson')).toHaveValue('Mouseless navigation');
  await expect(row.getByText('Practice (Active)')).toBeFocused();
  await (await library(page, 'Mouseless navigation')).getByText('Practice (Active)').click();
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Shift+Escape');
  await expect(host).toHaveCount(0);
});
test('revocation while practicing withdraws all live and synthetic content', async ({ page }) => {
  const revoke = await start(page);
  await (await library(page, 'Mouseless navigation')).getByText('Practice (Active)').click();
  revoke();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('Owner code')).toBeVisible();
  await expect(page.locator('.demo-host,.canvas-stage')).toHaveCount(0);
});

test('a stricter tab mask supersedes the practice snapshot', async ({ page }) => {
  await start(page);
  await searchFor(page, 'River');
  await page.keyboard.press('Shift+Enter');
  await (await library(page, 'Mouseless navigation')).getByText('Practice (Active)').click();
  await page.evaluate(() => {
    sessionStorage.setItem('canvas-narrow', '1');
    window.dispatchEvent(new StorageEvent('storage', { key: 'canvas-narrow', newValue: '1' }));
  });
  await expect(page.locator('.demo-host,.peek,.center')).toHaveCount(0);
  await expect(page.locator('.status-pill')).toHaveAccessibleName(/Narrow access/);
});

test('a caught demo failure rewinds the underlying field and scroll', async ({ page }) => {
  await start(page);
  const row = await library(page, 'Mouseless navigation');
  await page.evaluate(() => {
    const field = document.createElement('textarea');
    field.className = 'card-scroll';
    field.value = 'sample\n'.repeat(100);
    document.body.append(field);
    const modal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      modal.call(this);
      if (this.matches('.demo-host')) {
        field.setSelectionRange(0, 0);
        field.scrollTop = 0;
        this.querySelector('.practice-workspace')!.querySelectorAll('*').forEach(el => {
          // Measurement succeeds. Reading the rectangle in DemoHost.render fails.
          el.getBoundingClientRect = () => Object.defineProperty(new DOMRect(), 'left', {
            get() {
              field.dataset.failed = 'true';
              throw Error('injected demo render failure');
            },
          });
        });
      }
    };
    const close = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.close = function () {
      close.call(this);
      if (!this.matches('.demo-host')) {
        field.focus();
        field.setSelectionRange(2, 5);
        field.scrollTop = 60;
      }
    };
  });
  await row.getByText('Practice (Active)').click();
  await expect(page.locator('.demo-host')).toHaveCount(0);
  const field = page.locator('textarea.card-scroll');
  await expect(field).toHaveAttribute('data-failed', 'true');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(field).toBeFocused();
  expect(await field.evaluate((el: HTMLTextAreaElement) =>
    [el.selectionStart, el.selectionEnd, el.scrollTop])).toEqual([2, 5, 60]);
});

for (const change of ['removed', 'revised']) {
  test(`a synced lesson ${change} under the same policy exits practice`, async ({ page }) => {
    const spec = { trait_name: '#verifier-spec', entity_id: crypto.randomUUID(), revision: 1,
      data: defaultVerifierSpecs['#feature-lesson'], schema_version: 1, active_version: 1, diagnostics: [],
      schema_status: 'compatible', verifier_id: null, verifier_revision: null, link_revision: null };
    const lesson = { ...spec, trait_name: '#feature-lesson', entity_id: crypto.randomUUID(),
      data: { ...lessons.find(l => l.slug === 'mouseless')!, title: 'Synced navigation' },
      verifier_id: spec.entity_id, verifier_revision: 1, link_revision: 1 };
    const records = [spec, lesson];
    await start(page, records);
    await (await library(page, lesson.data.title)).getByText('Practice (Active)').click();
    await expect(page.locator('.demo-host')).toBeVisible();
    if (change === 'removed') records.pop();
    else lesson.revision++;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('.demo-host')).toHaveCount(0);
    await expect(page.locator('.canvas-stage')).toBeVisible();
  });
}
