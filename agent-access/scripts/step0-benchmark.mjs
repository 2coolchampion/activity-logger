// Run from agent-access with Node 22. Use --in-process for a socket-free
// workerd correctness run without Hyperdrive or a Wrangler dev listener.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import * as glue from 'loro-crdt/bundler/loro_wasm_bg.js';
import { workload } from './step0-workload.mjs';

const dir = mkdtempSync(join(tmpdir(), 'step0-'));
const config = ['--config', 'wrangler.step0.jsonc'];
const wrangler = 'node_modules/.bin/wrangler';
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
if (env.STEP0_POSTGRES_URL) {
  env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_STEP0_HYPERDRIVE = env.STEP0_POSTGRES_URL;
}
const mib = 1024 ** 2;

async function bundle() {
  execFileSync(wrangler, ['deploy', '--dry-run', ...config, '--outdir', dir], { env, stdio: 'inherit' });
  const files = readdirSync(dir).filter(name => /\.(m?js|wasm)$/.test(name));
  let raw = 0, gzip = 0;
  for (const file of files) {
    const data = readFileSync(join(dir, file));
    raw += data.length;
    gzip += gzipSync(data).length;
    console.log(file, { raw: data.length, gzip: gzipSync(data).length });
  }
  console.log('Bundle bytes', { raw, gzip, fitsFree3MiB: gzip <= 3*mib, fitsPaid10MiB: gzip <= 10*mib });
  const wasm = files.find(name => name.endsWith('.wasm'));
  const bytes = readFileSync(join(dir, wasm));
  // Workers freeze the clock during synchronous CPU work. Measure the
  // emitted module separately in Node/V8, excluding I/O and JS imports.
  const start = performance.now();
  const module = await WebAssembly.compile(bytes);
  const compiled = performance.now();
  const instance = await WebAssembly.instantiate(module, { './loro_wasm_bg.js': glue });
  glue.__wbg_set_wasm(instance.exports);
  instance.exports.__wbindgen_start?.();
  const doc = new glue.LoroDoc();
  console.log('Node V8 WASM ms', { compile: compiled - start, initAndFirstDoc: performance.now() - compiled });
  doc.free();
  // Use the actual adapter with the very same glue/instance measured above.
  const adapter = join(dir, 'adapter.mjs');
  execFileSync('node_modules/.bin/esbuild', [
    '../packages/text-stream/src/loro-adapter.ts', '--bundle', '--format=esm', '--external:file://*',
    '--alias:loro-crdt=' + import.meta.resolve('loro-crdt/bundler/loro_wasm_bg.js'),
    '--outfile=' + adapter,
  ], { stdio: 'inherit' });
  const { loroEngine } = await import(pathToFileURL(adapter));
  function cycles() {
    let stream = loroEngine.create();
    try {
      for (let i = 0; i < 100; i++) {
        const startUtf16 = i * 3;
        stream.replace(startUtf16, startUtf16, '🚀č');
        stream.promote({ spanId: 's' + i, startUtf16, endUtf16: startUtf16 + 2, label: '#secret' });
        const snapshot = stream.exportSnapshot();
        stream.dispose();
        stream = loroEngine.create(snapshot);
        if (stream.project().spans.length !== i + 1) throw new Error('Missing span');
      }
    } finally { stream.dispose(); }
  }
  const size = () => instance.exports.memory.buffer.byteLength;
  const before = size();
  cycles();
  const after = size();
  cycles();
  // WASM pages never shrink. Repeat to distinguish growth from allocator reuse.
  console.log('Node WASM linear memory bytes', { before, after100: after, afterRepeat: size(),
    growthBytes: after - before, repeatGrowthBytes: size() - after });
  return wasm;
}

function memory(pid) {
  // Only count workerd descendants of this benchmark. RSS and VmHWM
  // include runtime overhead and other isolates in the process.
  const processes = [];
  function walk(id) {
    try {
      const status = readFileSync('/proc/' + id + '/status', 'utf8');
      if (/^Name:\s+workerd$/m.test(status)) {
        const rssMiB = Number(status.match(/VmRSS:\s+(\d+)/)?.[1]) / 1024;
        const peakMiB = Number(status.match(/VmHWM:\s+(\d+)/)?.[1]) / 1024;
        const fields = readFileSync('/proc/' + id + '/stat', 'utf8').split(') ')[1].split(' ');
        // Fields 14 and 15, starting at field 3. Linux CLK_TCK = 100.
        const cpuMs = (Number(fields[11]) + Number(fields[12])) * 1000 / 100;
        if (Number.isFinite(rssMiB + peakMiB)) processes.push({ id, rssMiB, peakMiB, cpuMs, processPeakVs128MiB: peakMiB / 128 });
      }
      const children = readFileSync('/proc/' + id + '/task/' + id + '/children', 'utf8');
      for (const child of children.split(' ').filter(Boolean)) walk(child);
    } catch { /* Process exited or /proc unavailable. */ }
  }
  walk(pid);
  return processes;
}

async function dev(baseline) {
  const hello = join(dir, 'hello.json');
  writeFileSync(hello, JSON.stringify({ name: 'hello', main: 'hello.js', compatibility_date: '2026-11-30' }));
  writeFileSync(join(dir, 'hello.js'), 'export default { fetch() { return Response.json({revision:0}) } }');
  const options = baseline ? ['--config', hello] : config;
  const port = process.env.STEP0_PORT || '8794';
  const base = 'http://127.0.0.1:' + port + '/v1/step0/streams/bench-' + crypto.randomUUID() + '/';
  const start = performance.now();
  const child = spawn(wrangler, ['dev', '--local', ...options, '--ip', '127.0.0.1', '--port', port,
    '--persist-to', join(dir, 'state')], { env, stdio: 'inherit', detached: true });
  try {
    while (true) {
      if (child.exitCode !== null || performance.now() - start > 60000) throw new Error('Wrangler did not start');
      const response = await fetch(base + 'projection').catch(() => null);
      if (response?.ok && (await response.json()).revision === 0) break;
      await sleep(50);
    }
    const cold = memory(child.pid);
    if (baseline) {
      console.log('Hello-world workerd processes', cold);
      return cold;
    }
    console.log('Wrangler spawn to first DO projection ms', performance.now() - start);
    console.log('Cold workerd processes', cold);
    const samples = [];
    console.log(await workload((path, init) => fetch(base + path, init), 'step0-local-owner-token',
      () => samples.push(memory(child.pid))));
    const [before, warm] = samples;
    console.log('Warm workerd processes (128 MiB limit applies per isolate)', warm);
    return { before, warm };
  } finally {
    const stopped = new Promise(resolve => child.once('exit', resolve));
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already stopped. */ }
    if (child.exitCode === null && !child.signalCode) await stopped;
  }
}

async function inProcess(wasm) {
  copyFileSync('scripts/step0-workload.mjs', join(dir, 'workload.js'));
  copyFileSync('scripts/step0-in-process.mjs', join(dir, 'test.js'));
  writeFileSync(join(dir, 'test.capnp'), `
    using Workerd = import "/workerd/workerd.capnp";
    const config :Workerd.Config = (services = [(name = "step0", worker = (
      compatibilityDate = "2026-11-27", compatibilityFlags = ["global_fetch_strictly_public"],
      modules = [(name="test.js", esModule=embed "test.js"), (name="workload.js", esModule=embed "workload.js"),
        (name="step0-entry.js", esModule=embed "step0-entry.js"), (name="${wasm}", wasm=embed "${wasm}")],
      bindings = [(name="STEP0_TEXT_STREAM_ENABLED",text="true"), (name="STEP0_OWNER_TOKEN",text="owner"),
        (name="STEP0_TEXT_STREAMS",durableObjectNamespace=(className="Step0TextStreamDurableObject"))],
      durableObjectNamespaces=[(className="Step0TextStreamDurableObject",uniqueKey="step0",enableSql=true)],
      durableObjectStorage=(inMemory=void)
    ))]);
  `);
  const child = spawn('node_modules/.bin/workerd', ['test', join(dir, 'test.capnp')], { stdio: 'inherit', timeout: 30000 });
  let last;
  const timer = setInterval(() => { last = memory(child.pid)[0] ?? last; }, 25);
  try {
    const code = await new Promise((resolve, reject) => child.on('exit', resolve).on('error', reject));
    console.log('Sampled workerd process (128 MiB limit applies per isolate)', last);
    if (code !== 0) throw new Error('workerd test failed');
  } finally { clearInterval(timer); }
}

try {
  const wasm = await bundle();
  if (process.argv.includes('--in-process')) await inProcess(wasm);
  else {
    const baseline = await dev(true);
    const { before, warm } = await dev(false);
    if (baseline.length && warm.length) {
      const peak = processes => Math.max(...processes.map(p => p.peakMiB));
      const peakMiB = peak(warm);
      const incrementalMiB = peakMiB - peak(baseline);
      const cpuMs = warm.reduce((sum, p) => sum + p.cpuMs - (before.find(c => c.id === p.id)?.cpuMs ?? 0), 0);
      console.log('100 cycles, process estimates only (not isolate accounting)', {
        cpuMs, peakMiB, incrementalMiB, peakVs128MiB: peakMiB / 128, incrementalVs128MiB: incrementalMiB / 128,
      });
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
