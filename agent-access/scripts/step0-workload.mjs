// Shared by the HTTP benchmark and the socket-free workerd test.
export async function workload(fetchStream, token, sample = () => {}) {
  const timings = { edit: [], promote: [], reload: [] };
  const sizes = [];
  const origin = 'http://localhost:5173';
  async function call(path, body, series, credential = token) {
    const start = performance.now();
    const response = await fetchStream(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Step0-Owner-Token': credential, Origin: origin, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (!response.ok || response.headers.get('Access-Control-Allow-Origin') !== origin) {
      throw new Error(path + ' failed, status ' + response.status);
    }
    const data = await response.json();
    if (series) timings[series].push(performance.now() - start);
    if (data.projectionPending) throw new Error('Postgres projection pending, check local Hyperdrive');
    if (data.snapshotBytes) sizes.push(data.snapshotBytes);
    return data;
  }

  await call('bench');
  sample();
  for (let i = 0; i < 100; i++) {
    const startUtf16 = i * 3;
    await call('bench', { startUtf16, endUtf16: startUtf16, text: '🚀č' }, 'edit');
    await call('promote', {
      baseRevision: i * 2 + 1, spanId: 's' + i, startUtf16, endUtf16: startUtf16 + 2, label: '#secret',
    }, 'promote');
    const state = await call('reload', {}, 'reload');
    if (state.revision !== (i + 1) * 2) throw new Error('Revision mismatch');
  }
  sample();
  const stale = await fetchStream('promote', { method: 'POST', headers: { 'X-Step0-Owner-Token': token },
    body: JSON.stringify({ baseRevision: 0, spanId: 'stale', startUtf16: 0, endUtf16: 2 }) });
  if (stale.status !== 409) throw new Error('Stale selection accepted');
  const secret = 'projection?scope=graph:read-secret';
  for (const [path, owner] of [['projection', token], ['projection?scope=graph:read', token], [secret, 'invalid'], [secret, token]]) {
    const data = await call(path, undefined, undefined, owner);
    const expected = path === secret && owner === token ? '🚀č' : '[REDACTED]č';
    if (data.plainText !== expected.repeat(100) || data.spans.length !== 100 ||
        /snapshot|anchor|cursor|bytes/i.test(JSON.stringify(data))) throw new Error('Unsafe or incorrect projection');
  }
  for (const path of ['ws', 'bench', 'reload', 'promote']) {
    if ((await fetchStream(path, {})).status !== 403) throw new Error('Missing owner check on ' + path);
  }
  function stats(values) {
    values.sort((a, b) => a - b);
    return { count: values.length, p50: values[49], p95: values[94], max: values.at(-1) };
  }
  return {
    latencyMs: Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, stats(values)])),
    snapshotBytes: { initial: sizes[0], final: sizes.at(-1), max: Math.max(...sizes) },
  };
}
