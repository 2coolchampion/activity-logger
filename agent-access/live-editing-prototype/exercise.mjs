import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import * as Y from 'yjs';

const temp = await mkdtemp(join(tmpdir(), 'activity-logger-live-proof-'));
const reserve = createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const modes = ['revision', 'crdt'];
const fixture = { a: 'Walked 🚲 long way home.', b: 'Walked 🚲 quick way home.' };
const context = {};
let worker;
let workerOutput;

async function startWorker() {
  worker = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--ip', '127.0.0.1',
    '--port', String(port), '--inspector-port', '0', '--persist-to', join(temp, 'sqlite')],
  { detached: true, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' } });
  workerOutput = '';
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', (chunk) => { workerOutput += chunk.toString(); });
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try { if ((await fetch(origin)).ok) return; } catch { /* Wait for the loopback Worker. */ }
    if (worker.exitCode !== null) break;
    await delay(200);
  }
  throw new Error(`Could not start disposable Worker\n${workerOutput}`);
}

async function stopWorker() {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = once(worker, 'exit');
  process.kill(-worker.pid, 'SIGTERM');
  await exited;
}

async function profile(client) {
  return chromium.launchPersistentContext(join(temp, `profile-${client}`), {
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', args: ['--disable-background-networking'],
  });
}

async function load(client, room) {
  const page = await context[client].newPage();
  await page.goto(`${origin}/?client=${client}&room=${room}`);
  await page.waitForFunction(() => window.probe !== undefined);
  return page;
}

async function pair(room) {
  return Object.fromEntries(await Promise.all(['a', 'b'].map(async (client) => [client, await load(client, room)])));
}

async function state(page) { return page.evaluate(() => window.probe.view()); }
async function method(page, name, ...args) {
  return page.evaluate(([methodName, parameters]) => window.probe[methodName](...parameters), [name, args]);
}
async function connect(pages) { await Promise.all(Object.values(pages).map((page) => method(page, 'connect'))); }
async function close(pages) { await Promise.all(Object.values(pages).map((page) => page.close())); }
async function synced(page, body, rev) {
  await page.waitForFunction(([expected, revision]) => {
    const view = window.probe.view();
    return view.body === expected && view.rev === revision;
  }, [body, rev]);
}
async function writeUi(page, body) {
  await page.locator('#text').fill(body);
  await page.getByRole('button', { name: 'Save on this client' }).click();
  await page.waitForFunction(() => window.probe.view().pending !== null);
  return (await state(page)).pending;
}

async function overlapping(mode, first) {
  const second = first === 'a' ? 'b' : 'a';
  const pages = await pair(`${mode}-overlap-${first}`);
  await connect(pages);
  const initial = (await method(pages.a, 'api', 'snapshot')).data;
  await Promise.all(Object.values(pages).map((page) => method(page, 'disconnect')));
  const left = await method(pages.a, 'save', fixture.a, { bold: 'long' });
  const right = await writeUi(pages.b, fixture.b);
  await method(pages[first], 'connect');
  assert.equal((await method(pages[first], 'send')).data.outcome, 'accepted');
  await method(pages[second], 'connect');
  const terminal = (await method(pages[second], 'send')).data;
  if (mode === 'revision') {
    assert.equal(terminal.outcome, 'conflict');
    assert.equal(terminal.incoming, fixture[second]);
    assert.equal(terminal.accepted, fixture[first]);
    await synced(pages.a, fixture[first], 1);
    await synced(pages.b, fixture[first], 1);
    await pages[second].reload();
    await pages[second].waitForFunction(() => window.probe !== undefined);
    assert.equal((await state(pages[second])).recovery[0].incoming, fixture[second]);
    await method(pages[second], 'connect');
    await writeUi(pages[first], 'Later accepted edit.');
    await method(pages[first], 'send');
    await synced(pages[second], 'Later accepted edit.', 2);
    assert.equal((await state(pages[second])).recovery[0].accepted, fixture[first]);
    console.log(`revision ${first} first: one accepted revision, both overlapping versions recovered after reload and later write`);
  } else {
    assert.equal(terminal.outcome, 'accepted');
    const merged = (await state(pages[second])).body;
    assert.match(merged, /^(Walked 🚲 (?:quick way long way|long way quick way) home\.)$/u);
    await synced(pages[first], merged, 2);
    const formatted = (await state(pages[first])).delta;
    assert(formatted.some(({ insert, attributes }) => insert.includes('long') && attributes?.bold));
    const apply = (...operations) => {
      const doc = new Y.Doc();
      for (const update of [initial.update, ...operations.map((operation) => operation.update)]) {
        Y.applyUpdate(doc, Buffer.from(update, 'base64'));
      }
      const result = doc.getText('note').toDelta();
      doc.destroy();
      return result;
    };
    assert.deepEqual(apply(left, right, right), apply(right, left));
    assert.deepEqual(formatted, apply(left, right));
    const replay = await method(pages[second], 'api', 'write', { method: 'POST', body: JSON.stringify({
      ...(second === 'b' ? right : left), id: 'same-update-fresh-operation',
    }) });
    assert.equal(replay.data.rev, 2);
    console.log(`crdt ${first} first: ${JSON.stringify(merged)}, formatting converged, duplicate binary update stayed at revision 2`);
  }
  await close(pages);
}

async function restartAndRetry() {
  const rooms = Object.fromEntries(await Promise.all(modes.map(async (mode) => [mode, await pair(`${mode}-restart`)])));
  const operations = {};
  const committed = {};
  for (const mode of modes) {
    const pages = rooms[mode];
    await connect(pages);
    operations[mode] = await writeUi(pages.a, 'Saved 🚲 across a lost reply.');
    await pages.a.route(`**/api/${mode}-restart/write`, (route) => route.abort('connectionreset'), { times: 1 });
    await assert.rejects(method(pages.a, 'send'));
    assert.equal((await method(pages.b, 'api', 'snapshot')).data.rev, 0);
    assert.equal((await state(pages.a)).pending.id, operations[mode].id);
    await pages.a.route(`**/api/${mode}-restart/write`, async (route) => {
      const response = await route.fetch();
      committed[mode] = await response.json();
      await route.abort('connectionreset');
    });
    await assert.rejects(method(pages.a, 'send'));
    assert.equal(committed[mode].rev, 1);
    assert.equal((await state(pages.a)).pending.id, operations[mode].id);
  }
  await context.a.close();
  await stopWorker();
  await startWorker();
  context.a = await profile('a');
  for (const mode of modes) {
    const page = await load('a', `${mode}-restart`);
    assert.equal((await state(page)).pending.id, operations[mode].id);
    await method(page, 'connect');
    assert.deepEqual((await method(page, 'send')).data, committed[mode]);
    await synced(page, 'Saved 🚲 across a lost reply.', 1);
    const bad = await method(page, 'api', 'write', { method: 'POST', body: JSON.stringify({
      ...operations[mode], body: 'Mutated the same operation.',
    }) });
    assert.equal(bad.status, 409);
    const receipts = await method(page, 'api', 'receipts');
    assert.equal(receipts.data.length, 1);
    assert.equal(receipts.data[0].author, 'a');
    assert.equal(receipts.data[0].clientTime, operations[mode].clientTime);
    assert(Number.isSafeInteger(receipts.data[0].serverTime));
    await page.close();
    await rooms[mode].b.close();
    console.log(`${mode} restart: pre-commit drop left revision 0, browser and Worker restarted after committed reply loss, one revision and exact receipt`);
  }
}

async function deletedAndExpired(mode) {
  const pages = await pair(`${mode}-deleted`);
  await connect(pages);
  await method(pages.b, 'disconnect');
  await writeUi(pages.b, 'An offline edit to retain 🚲.');
  await method(pages.a, 'save', '', { kind: 'delete' });
  assert.equal((await method(pages.a, 'send')).data.outcome, 'accepted');
  await method(pages.b, 'connect');
  const recovered = (await method(pages.b, 'send')).data;
  assert.equal(recovered.outcome, 'deleted');
  assert.equal(recovered.incoming, 'An offline edit to retain 🚲.');
  assert.equal(recovered.accepted, null);
  assert.equal(recovered.rev, 1);
  const received = (await state(pages.b)).notifications.length;
  assert.equal((await method(pages.b, 'api', 'expire', { method: 'POST' })).status, 200);
  await pages.b.waitForFunction(() => window.probe.view().lastClose === 1008);
  assert.equal((await method(pages.b, 'api', 'snapshot')).status, 403);
  assert.equal((await method(pages.b, 'api', 'write', { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await state(pages.b)).notifications.length, received);
  await assert.rejects(method(pages.b, 'connect'));
  await close(pages);
  console.log(`${mode} deletion and expiry: retired identity stayed retired, stale text retained, expired profile read/write and socket denied`);
}

async function measure(mode) {
  const pages = await pair(`${mode}-measure`);
  await connect(pages);
  let checkpoint = 0;
  for (const [author, peer, body] of [
    ['a', 'b', 'Walked 🚲 home in the rain.'], ['b', 'a', 'Walked 🚲 home in the rain and ate lunch.'],
    ['a', 'b', 'Walked 🚲 home and ate lunch.'], ['b', 'a', 'Walked 🚲 home and ate lunch. 大雨'],
  ]) {
    await writeUi(pages[author], body);
    await pages[author].getByRole('button', { name: 'Send saved edit' }).click();
    checkpoint += 1;
    await synced(pages[author], body, checkpoint);
    await synced(pages[peer], body, checkpoint);
    await pages[author].waitForFunction(() => window.probe.view().pending === null);
  }
  assert.equal((await state(pages.a)).notifications.length, 4);
  assert.equal((await state(pages.b)).notifications.length, 4);
  const metrics = (await method(pages.a, 'api', 'metrics')).data;
  assert.equal(metrics.socketMessagesOut, 8);
  assert.equal(metrics.storedBodyBytes, Buffer.byteLength('Walked 🚲 home and ate lunch. 大雨'));
  console.log(`measure ${mode}: ${JSON.stringify(metrics)}`);
  await close(pages);
}

async function editBeforeStaleDelete(mode) {
  const pages = await pair(`${mode}-edit-then-delete`);
  await connect(pages);
  await method(pages.a, 'disconnect');
  await method(pages.a, 'save', '', { kind: 'delete' });
  await writeUi(pages.b, 'A saved edit before deletion 🚲.');
  await method(pages.b, 'send');
  await method(pages.a, 'connect');
  const stale = (await method(pages.a, 'send')).data;
  assert.equal(stale.outcome, 'conflict');
  assert.equal(stale.accepted, 'A saved edit before deletion 🚲.');
  assert.equal(stale.rev, 1);
  await method(pages.a, 'save', '', { kind: 'delete' });
  await method(pages.a, 'send');
  await synced(pages.b, null, 2);
  assert.equal((await state(pages.b)).retired, true);
  console.log(`${mode} edit before deletion: stale deletion required explicit reissue against revision 1`);
  await close(pages);
}

async function replacementIntent(mode) {
  const pages = await pair(`${mode}-replace-number`);
  await connect(pages);
  await writeUi(pages.a, 'Walked 10 minutes.');
  await method(pages.a, 'send');
  await synced(pages.b, 'Walked 10 minutes.', 1);
  await Promise.all(Object.values(pages).map((page) => method(page, 'disconnect')));
  await writeUi(pages.a, 'Walked 15 minutes.');
  await writeUi(pages.b, 'Walked 20 minutes.');
  await method(pages.a, 'connect');
  await method(pages.a, 'send');
  await method(pages.b, 'connect');
  const result = (await method(pages.b, 'send')).data;
  if (mode === 'revision') {
    assert.equal(result.outcome, 'conflict');
    assert.equal(result.accepted, 'Walked 15 minutes.');
    assert.equal(result.incoming, 'Walked 20 minutes.');
  } else {
    assert.equal(result.outcome, 'accepted');
    assert.notEqual(result.accepted, 'Walked 15 minutes.');
    assert.notEqual(result.accepted, 'Walked 20 minutes.');
    await synced(pages.a, result.accepted, 3);
  }
  console.log(`${mode} concurrent number replacement: ${JSON.stringify(result.accepted)} (${result.outcome})`);
  await close(pages);
}

try {
  await startWorker();
  [context.a, context.b] = await Promise.all(['a', 'b'].map(profile));
  for (const mode of modes) {
    await overlapping(mode, 'a');
    await overlapping(mode, 'b');
    await replacementIntent(mode);
    await deletedAndExpired(mode);
    await editBeforeStaleDelete(mode);
    await measure(mode);
  }
  await restartAndRetry();
} catch (error) {
  console.error(workerOutput);
  throw error;
} finally {
  await Promise.all(Object.values(context).map((client) => client.close()));
  await stopWorker();
  await rm(temp, { recursive: true, force: true });
}
