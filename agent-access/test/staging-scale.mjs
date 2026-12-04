import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import test from 'node:test';
import { stageHttpsRelay, startStagingWorker } from './staging-worker.mjs';

const sizes = (process.env.STAGE_SCALE_SIZES ?? '16,256,1024').split(',').map(Number);
assert.ok(sizes.every((size) => Number.isSafeInteger(size) && size >= 4), 'Use comma-separated counts of at least four notes');
const interruptionSize = sizes.find((size) => size >= 128) ?? sizes.at(-1);
const date = Date.parse('2026-12-01T10:00:00Z');
const partLength = 16 * 1024;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const observer = 'test/fixtures/staging-scale-observer.ts';

function change(sequence, kind, removed, inserted, offset = 0) {
  return { sequence, group_id: sequence, at_ms: date + sequence * 1000, kind,
    offset_utf16: offset, removed, inserted, gap_ms: 1000 };
}

function note(id, text, history = [change(1, 'insert', '', text)]) {
  return { id, text, formatting: '[]', created_at_ms: date, updated_at_ms: history.at(-1).at_ms,
    legacy_saved_time: false, zone_id_at_capture: 'Europe/Zagreb', history };
}

function corpus(count) {
  return Array.from({ length: count }, (_, index) => {
    const id = `scale-${String(index).padStart(6, '0')}`;
    const text = `Note ${index} — café 雪 📝\n` + 'Synthetic detail. '.repeat([4, 16, 64, 256][index % 4]);
    if (index === 0) return note(id, '', [change(1, 'insert', '', text), change(2, 'delete', text, '')]);
    if (index === 1 && count >= 128) {
      const revisions = ['A', 'B', 'C'].map((letter) => letter.repeat(448 * 1024));
      return note(id, revisions.at(-1), revisions.map((value, version) =>
        change(version + 1, version ? 'replace' : 'insert', revisions[version - 1] ?? '', value)));
    }
    return note(id, text);
  });
}

function batchesFor(events, previousBatches = 0, previousEvents = 0) {
  const batches = [];
  for (const [index, { id, payload }] of events.entries()) {
    const sequence = previousEvents + index + 1;
    if (payload === null) {
      batches.push({ number: previousBatches + batches.length + 1, sequence, noteId: id, offset: 0, part: null, final: true });
      continue;
    }
    let offset = 0;
    while (offset < payload.length) {
      let end = Math.min(offset + partLength, payload.length);
      if (end < payload.length && /[\uD800-\uDBFF]/.test(payload[end - 1])) end--;
      batches.push({ number: previousBatches + batches.length + 1, sequence, noteId: id,
        offset, part: payload.slice(offset, end), final: end === payload.length });
      offset = end;
    }
  }
  return batches;
}

function checkpoint(through, events) {
  const latest = new Map(events.map(({ id, payload }) => [id, payload]));
  const manifest = [...latest.keys()].sort().map((id) => latest.get(id) === null
    ? `deleted ${id}\n` : `note ${id} ${digest(latest.get(id))}\n`).join('');
  return { through, sequence: events.length, manifest: digest(`staged-text-v1\n${manifest}`) };
}

function measureRequest(worker, phases) {
  return async (phase, path, key, payload, expected = 200) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const stats = phases[phase] ??= { httpRequests: 0, elapsedMs: 0, d1Calls: 0, d1Statements: 0,
      maxD1Calls: 0, maxD1Statements: 0, requestBytes: 0, responseBytes: 0, maxResponseBytes: 0 };
    const start = performance.now();
    stats.httpRequests++;
    stats.requestBytes += Buffer.byteLength(body ?? '');
    let response, received;
    try {
      response = await fetch(worker.origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body,
        signal: AbortSignal.timeout(30_000) });
      received = await response.text();
    } catch (error) {
      throw new Error(`${phase} request failed`, { cause: error });
    } finally {
      stats.elapsedMs += performance.now() - start;
    }
    const bytes = Buffer.byteLength(received);
    stats.responseBytes += bytes;
    stats.maxResponseBytes = Math.max(bytes, stats.maxResponseBytes);
    assert.equal(response.status, expected, `${phase} ${path.split('/').at(-1)} returned HTTP ${response.status}`);
    const header = response.headers.get('X-Staging-Scale-D1');
    assert.match(header ?? '', /^\d+,\d+$/);
    const [calls, statements] = header.split(',').map(Number);
    stats.d1Calls += calls;
    stats.d1Statements += statements;
    stats.maxD1Calls = Math.max(calls, stats.maxD1Calls);
    stats.maxD1Statements = Math.max(statements, stats.maxD1Statements);
    return JSON.parse(received);
  };
}

function sendThroughRelay(relay, path, key, batch) {
  const body = JSON.stringify(batch);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(relay.origin + path, { method: 'POST', ca: relay.cert,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.setTimeout(30_000, () => request.destroy(new Error('Timed out waiting for the interrupted acknowledgement')));
    request.once('error', reject);
    request.end(body);
  });
}

for (const size of sizes) {
  test(`staging scale with ${size} generated note identities`, { timeout: 240_000 }, async (t) => {
    const worker = await startStagingWorker(t, { activation: true, entrypoint: observer });
    const path = `/v1/staging-fixture/${randomUUID()}`;
    const notes = corpus(size);
    const events = notes.map((item) => ({ id: item.id, payload: JSON.stringify(item) }));
    const retired = notes.pop();
    events.push({ id: retired.id, payload: null });
    const batches = batchesFor(events);
    const report = { node: process.version, generatedIdentities: size, activeNotes: notes.length, retiredNotes: 1,
      initialEvents: events.length, initialBatches: batches.length,
      activeTextBytes: notes.reduce((total, item) => total + Buffer.byteLength(item.text), 0),
      totalInitialPayloadBytes: events.reduce((total, item) => total + Buffer.byteLength(item.payload ?? ''), 0),
      largestHistoryBytes: notes.reduce((largest, item) => Math.max(largest, Buffer.byteLength(JSON.stringify(item.history))), 0),
      phases: {} };
    t.after(() => t.diagnostic(JSON.stringify(report)));
    const measure = measureRequest(worker, report.phases);
    const stage = (phase, operation, payload) => measure(phase, `${path}/${operation}`, worker.stageKey, payload);
    const ordinary = (phase, operation) => measure(phase, `/v1/fixture/${operation}`, worker.otherKey);

    const replay = size === interruptionSize
      ? batches.slice(Math.floor(batches.length / 2)).find(({ final }) => final) : undefined;
    for (const batch of batches) {
      if (batch === replay) {
        const relay = await stageHttpsRelay(t, worker);
        relay.interruptBatches('after-commit');
        const start = performance.now();
        await assert.rejects(sendThroughRelay(relay, `${path}/batches`, worker.stageKey, batch), { code: 'ECONNRESET' });
        assert.equal(relay.requests.at(-1)?.status, 200);
        report.interrupted = { batch: batch.number, event: batch.sequence, committed: true, lostHttpRequest: 1,
          requestBytes: Buffer.byteLength(JSON.stringify(batch)), elapsedMs: performance.now() - start };
        assert.deepEqual(await stage('resume', 'batches', batch), { acknowledged: batch.number });
        assert.deepEqual(await stage('resume', `checkpoint?through=${batch.number}`),
          checkpoint(batch.number, events.slice(0, batch.sequence)));
      } else {
        assert.deepEqual(await stage('upload', 'batches', batch), { acknowledged: batch.number });
      }
    }
    const expected = checkpoint(batches.length, events);
    assert.deepEqual(await stage('verify', `checkpoint?through=${batches.length}`), expected);
    const active = await stage('activation', 'activation', expected);
    assert.equal(active.state, 'active');
    assert.deepEqual(await stage('activationStatus', 'activation'), active);
    const snapshot = await ordinary('snapshot', 'snapshot');
    if (size === 744 || size === 1024) {
      // Leave half of the hosted Free allowance available on the rehearsed corpus.
      assert.ok(report.phases.snapshot.d1Calls <= 25, 'initial snapshot exceeded the rehearsal D1 budget');
    }
    assert.equal(snapshot.cursor, active.cursor);
    assert.deepEqual(snapshot.notes.map(({ noteId }) => noteId), notes.map(({ id }) => id));
    for (const [index, item] of notes.entries()) {
      const actual = snapshot.notes[index];
      assert.equal(actual.revision, 1);
      assert.equal(actual.text, item.text, `snapshot text for ${item.id}`);
      assert.equal(digest(JSON.stringify(actual.migration)), digest(events[index].payload), `snapshot payload for ${item.id}`);
    }
    assert.deepEqual(snapshot.retired, [{ noteId: retired.id, revision: 1, deleted: true }]);

    const suffix = ' Next ☀️';
    const updates = notes.slice(0, 120).map((item) => {
      const sequence = item.history.length + 1;
      return note(item.id, item.text + suffix, [...item.history, change(sequence, 'insert', '', suffix, item.text.length)]);
    });
    const changes = updates.map((item) => ({ id: item.id, payload: JSON.stringify(item) }));
    for (const batch of batchesFor(changes, batches.length, events.length)) {
      assert.deepEqual(await stage('liveUpload', 'live-batches', batch), { acknowledged: batch.number });
    }
    let cursor = snapshot.cursor;
    for (let offset = 0; offset < updates.length; offset += 100) {
      const page = await ordinary('feed', `changes?after=${cursor}&limit=100`);
      assert.equal(page.more, offset + 100 < updates.length);
      const expectedPage = updates.slice(offset, offset + 100);
      assert.deepEqual(page.changes.map(({ noteId }) => noteId), expectedPage.map(({ id }) => id));
      for (const [index, item] of expectedPage.entries()) {
        const actual = page.changes[index];
        assert.equal(actual.revision, 2);
        assert.equal(digest(JSON.stringify(actual.migration)), digest(changes[offset + index].payload), `feed payload for ${item.id}`);
      }
      assert.notEqual(page.cursor, cursor);
      cursor = page.cursor;
    }
    assert.deepEqual(await ordinary('feedTail', `changes?after=${cursor}&limit=100`), { changes: [], cursor, more: false });
    assert.equal((await ordinary('currentSnapshot', 'snapshot')).cursor, cursor);
    if (size === 744 || size === 1024) {
      assert.ok(report.phases.currentSnapshot.d1Calls <= 25, 'current snapshot exceeded the rehearsal D1 budget');
    }
  });
}

test('a current note one byte over the fixture limit stays private', { timeout: 120_000 }, async (t) => {
  const worker = await startStagingWorker(t, { activation: true, entrypoint: observer });
  const path = `/v1/staging-fixture/${randomUUID()}`;
  const item = note('scale-oversized', 'X'.repeat(512 * 1024 + 1));
  const events = [{ id: item.id, payload: JSON.stringify(item) }];
  const batches = batchesFor(events);
  const report = { oversizedCurrentTextBytes: Buffer.byteLength(item.text), initialBatches: batches.length, phases: {} };
  t.after(() => t.diagnostic(JSON.stringify(report)));
  const measure = measureRequest(worker, report.phases);
  for (const batch of batches) {
    assert.deepEqual(await measure('upload', `${path}/batches`, worker.stageKey, batch), { acknowledged: batch.number });
  }
  const expected = checkpoint(batches.length, events);
  assert.deepEqual(await measure('verify', `${path}/checkpoint?through=${batches.length}`, worker.stageKey), expected);
  assert.deepEqual(await measure('activationRejected', `${path}/activation`, worker.stageKey, expected, 409),
    { error: 'checkpoint_changed' });
  await measure('snapshotDenied', '/v1/fixture/snapshot', worker.otherKey, undefined, 404);
});
