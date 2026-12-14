import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploy } from './deploy-skill.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

function bundle(document, files = {}) {
  const resources = Object.entries(files).map(([relative_path, content]) => ({ relative_path, content }));
  const entries = Object.entries({ ...files, 'SKILL.md': document }).sort(([a], [b]) => (a < b ? -1 : 1));
  const manifest = entries.map(([relative_path, text]) => ({ relative_path, sha256: hash(text) }));
  return {
    document,
    resources,
    version: '1',
    manifest,
    digest: hash(JSON.stringify(manifest.map((f) => [f.relative_path, f.sha256]))),
    source_revision: hash(document),
    lineage: hash('authorized dependencies'),
  };
}

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'skill-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'harness'),
    state = join(dir, 'private');
  for (const path of [root, state]) fs.mkdirSync(path, { mode: 0o700 });
  const config = join(dir, 'config.json');
  const skill_id = randomUUID();
  const settings = {
    enabled: true,
    root,
    state,
    skill_id,
    destination: 'harness',
    origin: 'https://worker.invalid',
  };
  fs.writeFileSync(config, JSON.stringify(settings));
  const worker = {
    result: bundle('Instructions 🦉\n', { 'bin/sample.sh': 'exit 1\n' }),
    async post(url, options) {
      const { step, operation_id, installed, recovery, ...input } = JSON.parse(options.body);
      if (url === settings.origin + '/v2/actions/skill_deployment_step') {
        const response = {
          operation_id,
          run_id: operation_id,
          status: { dispatch: 'pending', failure: 'failed', success: 'ready' }[step],
        };
        return Response.json(response, { status: worker.status ?? 200 });
      }
      assert.equal(url, settings.origin + '/v2/actions/authorize_skill_deployment');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(input, { skill_id, scope: 'global', destination: 'harness' });
      worker.beforeResponse?.();
      for (const ref of [installed, recovery])
        if (ref && ref.lineage !== worker.result.lineage) return new Response(null, { status: 403 });
      return Response.json(worker.result, { status: worker.status ?? 200 });
    },
  };
  const run = (verb, id) => deploy(config, verb, id, 'synthetic', worker.post);
  return { root, state, worker, run, config, settings, current: join(root, 'current') };
}

test('dry run matches live bytes and leaves the harness untouched', async (t) => {
  const { root, worker, run } = fixture(t);
  const preview = await run('preview');
  assert.equal(preview.digest, worker.result.digest);
  assert.deepEqual(preview.manifest, worker.result.manifest);
  assert.deepEqual(preview.added, ['SKILL.md', 'bin/sample.sh']);
  assert.equal(preview.current_id, null);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.ok(!JSON.stringify(preview).includes('Instructions'));
});

test('installs exact inert files once, diffs edits and recovers prior bytes', async (t) => {
  const { root, current, state, run, worker } = fixture(t);
  const other = join(root, 'other');
  fs.writeFileSync(other, 'untouched');
  const first = await run('preview');
  const one = await run('apply', first.preview_id);
  const original = fs.realpathSync(current);
  assert.equal(fs.readFileSync(join(current, 'SKILL.md'), 'utf8'), worker.result.document);
  assert.equal(fs.readFileSync(join(current, 'bin/sample.sh'), 'utf8'), 'exit 1\n');
  assert.equal(fs.statSync(join(current, 'bin/sample.sh')).mode & 0o111, 0);
  await assert.rejects(run('apply', first.preview_id));
  worker.result = bundle('changed', { 'docs/new.txt': 'new' });
  const next = await run('preview');
  assert.deepEqual(next.added, ['docs/new.txt']);
  assert.deepEqual(next.replaced, ['SKILL.md']);
  assert.deepEqual(next.removed, ['bin/sample.sh']);
  assert.equal(next.current_id, one.current_id);
  const two = await run('apply', next.preview_id);
  assert.deepEqual(fs.readdirSync(current).sort(), ['SKILL.md', 'docs']);
  assert.equal(fs.readFileSync(join(original, 'SKILL.md'), 'utf8'), 'Instructions 🦉\n');
  await assert.rejects(run('rollback', one.current_id));
  await run('rollback', two.current_id);
  assert.equal(fs.readFileSync(join(current, 'SKILL.md'), 'utf8'), 'Instructions 🦉\n');
  assert.equal(fs.readFileSync(other, 'utf8'), 'untouched');
  await assert.rejects(run('apply', next.preview_id));
  const audit = fs.readFileSync(join(state, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(audit, /sample|Instructions|synthetic|exit 1|changed/);
  assert.match(audit, /rollback/);
  assert.match(audit, /refused/);
});

test('interrupted staging keeps the old tree and a fresh invocation can retry', async (t) => {
  const { config, current, worker, run } = fixture(t);
  await run('apply', (await run('preview')).preview_id);
  const before = fs.realpathSync(current);
  worker.result = bundle('after interruption');
  const review = await run('preview');
  const { spawnSync } = await import('node:child_process');
  const module = new URL('./deploy-skill.mjs', import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { deploy } from ${JSON.stringify(module)};
    let requests = 0;
    await deploy(process.argv[1], 'apply', process.argv[2], 'synthetic', async () => {
      if (++requests === 2) process.exit(42);
      return Response.json(${JSON.stringify(worker.result)});
    });
  `,
      config,
      review.preview_id,
    ],
    { env: {}, timeout: 10000, stdio: 'ignore' },
  );
  assert.equal(child.status, 42);
  assert.equal(fs.realpathSync(current), before);
  await run('apply', review.preview_id);
  assert.equal(fs.readFileSync(join(current, 'SKILL.md'), 'utf8'), 'after interruption');
});

test('same bytes with a new revision invalidate a review, including at dispatch', async (t) => {
  const { worker, run, current } = fixture(t);
  const review = await run('preview');
  worker.result.source_revision = hash('new contributor revision');
  await assert.rejects(run('apply', review.preview_id));
  const next = await run('preview');
  let calls = 0;
  worker.beforeResponse = () => {
    if (++calls === 2) worker.result.source_revision = hash('later revision');
  };
  await assert.rejects(run('apply', next.preview_id));
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(current), false);
});

test('secret Span, Streamer Mode or lost grant at the last check cannot expose prior paths or publish', async (t) => {
  const { worker, current, run, state } = fixture(t);
  await run('apply', (await run('preview')).preview_id);
  const before = fs.realpathSync(current);
  worker.result = bundle('updated');
  const review = await run('preview');
  let calls = 0;
  worker.beforeResponse = () => {
    if (++calls === 2) worker.status = 403;
  };
  await assert.rejects(run('apply', review.preview_id), /^Error: Skill deployment unavailable$/);
  await assert.rejects(run('preview'), /^Error: Skill deployment unavailable$/);
  assert.equal(fs.realpathSync(current), before);
  worker.status = 200;
  worker.result.lineage = hash('different tenant or dependencies');
  await assert.rejects(run('preview'), /^Error: Skill deployment unavailable$/);
  assert.doesNotMatch(fs.readFileSync(join(state, 'audit.jsonl'), 'utf8'), /updated|sample|Instructions/);
});

test('rollback requires unchanged lineage, intact prior files and a fresh live grant', async (t) => {
  const { run, worker, current } = fixture(t);
  await run('apply', (await run('preview')).preview_id);
  const old = fs.realpathSync(current);
  worker.result = bundle('second');
  const { current_id } = await run('apply', (await run('preview')).preview_id);
  const rollback = () => run('rollback', current_id);
  const lineage = worker.result.lineage;
  worker.result.lineage = hash('exclusion');
  await assert.rejects(rollback());
  worker.result.lineage = lineage;
  let calls = 0;
  worker.beforeResponse = () => {
    if (++calls === 2) worker.status = 403;
  };
  await assert.rejects(rollback());
  worker.status = 200;
  fs.writeFileSync(join(old, 'SKILL.md'), 'drift');
  await assert.rejects(rollback());
  assert.equal(fs.readFileSync(join(current, 'SKILL.md'), 'utf8'), 'second');
});

test('rejects forged digest, unsafe paths, collisions and oversized replies before staging', async (t) => {
  const { worker, run, root } = fixture(t);
  for (const path of [
    '../escape',
    '/tmp/absolute',
    '%2e%2e/escape',
    'a\\b',
    'x//y',
    'skill.md',
    'CON',
    'a/.hidden',
    'a/b/c/d/e/f/g/h/i',
  ]) {
    worker.result = bundle('doc', { [path]: 'x' });
    await assert.rejects(run('preview'));
  }
  for (const files of [
    { dir: 'x', 'dir/file': 'x' },
    { 'Dir/a': 'x', 'dir/b': 'x' },
  ]) {
    worker.result = bundle('doc', files);
    await assert.rejects(run('preview'));
  }
  worker.result = bundle('doc');
  worker.result.digest = hash('forged');
  await assert.rejects(run('preview'));
  worker.result = bundle('doc');
  worker.result.document = 'tampered';
  await assert.rejects(run('preview'));
  worker.result = bundle('💡'.repeat(65537));
  await assert.rejects(run('preview'));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('refuses unmanaged directory, symlink escape and drift during staging', async (t) => {
  const { worker, run, root, current } = fixture(t);
  fs.mkdirSync(current);
  await assert.rejects(run('preview'));
  fs.rmdirSync(current);
  fs.symlinkSync(root, current);
  await assert.rejects(run('preview'));
  fs.unlinkSync(current);
  await run('apply', (await run('preview')).preview_id);
  const before = fs.realpathSync(current);
  worker.result = bundle('different');
  const review = await run('preview');
  let calls = 0;
  worker.beforeResponse = () => {
    if (++calls === 2) fs.writeFileSync(join(current, 'added'), 'unrelated');
  };
  await assert.rejects(run('apply', review.preview_id));
  assert.equal(fs.realpathSync(current), before);
  assert.equal(fs.readFileSync(join(current, 'added'), 'utf8'), 'unrelated');
  fs.unlinkSync(join(current, 'added'));
  const script = join(current, 'bin/sample.sh');
  fs.unlinkSync(script);
  fs.symlinkSync(root, script);
  await assert.rejects(run('preview'));
});

test('only one writer can prepare a reviewed destination', async (t) => {
  const { worker, run } = fixture(t);
  const review = await run('preview');
  let competitor;
  worker.beforeResponse = () => {
    worker.beforeResponse = undefined;
    competitor = assert.rejects(run('apply', review.preview_id));
  };
  await run('apply', review.preview_id);
  await competitor;
});

test('local opt-in, configured destination and live config are mandatory', async (t) => {
  const { worker, run, settings, config, current } = fixture(t);
  const save = (changes) => fs.writeFileSync(config, JSON.stringify({ ...settings, ...changes }));
  for (const changes of [
    { enabled: undefined },
    { destination: 'other' },
    { origin: 'http://worker.invalid' },
  ]) {
    save(changes);
    await assert.rejects(run('preview'));
  }
  save({});
  const review = await run('preview');
  let calls = 0;
  worker.beforeResponse = () => {
    if (++calls === 2) save({ enabled: false });
  };
  await assert.rejects(run('apply', review.preview_id));
  assert.equal(fs.existsSync(current), false);
});

test('restart after the pointer moved records recovery without a second switch', async (t) => {
  const { config, current, worker, run, state } = fixture(t);
  await run('apply', (await run('preview')).preview_id);
  worker.result = bundle('complete new version', { 'nested/item': 'whole' });
  const review = await run('preview');
  const { spawnSync } = await import('node:child_process');
  const module = new URL('./deploy-skill.mjs', import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { deploy } from ${JSON.stringify(module)};
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith('/current')) process.exit(43);
    };
    syncBuiltinESMExports();
    await deploy(process.argv[1], 'apply', process.argv[2], 'synthetic', async (_,options) => {
      const {step,operation_id}=JSON.parse(options.body);
      return Response.json(step ? {operation_id,run_id:operation_id,status:'pending'} : ${JSON.stringify(worker.result)});
    });
  `,
      config,
      review.preview_id,
    ],
    { env: {}, timeout: 10000, stdio: 'ignore' },
  );
  assert.equal(child.status, 43);
  const after = fs.realpathSync(current);
  assert.equal(fs.readFileSync(join(current, 'nested/item'), 'utf8'), 'whole');
  await assert.rejects(run('apply', review.preview_id));
  assert.equal(fs.realpathSync(current), after);
  assert.match(fs.readFileSync(join(state, 'audit.jsonl'), 'utf8'), /recovered-commit/);
  await run('rollback', (await run('preview')).current_id);
  assert.equal(fs.readFileSync(join(current, 'SKILL.md'), 'utf8'), 'Instructions 🦉\n');
});

test('CLI calls the Worker with the configured scope and never prints raw errors or contents', async (t) => {
  const { config, settings, worker } = fixture(t);
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('./deploy-skill.mjs', import.meta.url));
  fs.writeFileSync(config, JSON.stringify({ ...settings, scope: 'client:personal' }));
  const run = (status) => {
    const fake = `
      globalThis.fetch = async (url, options) => {
        if (JSON.parse(options.body).scope !== 'client:personal' ||
            options.headers.Authorization !== 'Bearer synthetic') process.exit(9);
        return Response.json(${JSON.stringify(worker.result)}, { status: ${status} });
      };
    `;
    const out = config + '.out',
      err = config + '.err';
    const stdout = fs.openSync(out, 'w'),
      stderr = fs.openSync(err, 'w');
    try {
      const child = spawnSync(
        process.execPath,
        ['--import', 'data:text/javascript,' + encodeURIComponent(fake), cli, 'preview', config],
        { stdio: ['ignore', stdout, stderr], env: { ACTIVITY_LOGGER_TOKEN: 'synthetic' }, timeout: 10000 },
      );
      if (child.error) throw child.error;
      return {
        status: child.status,
        stdout: fs.readFileSync(out, 'utf8'),
        stderr: fs.readFileSync(err, 'utf8'),
      };
    } finally {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
    }
  };
  const success = run(200);
  assert.equal(success.status, 0);
  assert.equal(JSON.parse(success.stdout).digest, worker.result.digest);
  assert.doesNotMatch(success.stdout + success.stderr, /synthetic|Instructions|exit 1/);
  const denied = run(403);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.doesNotMatch(denied.stderr, /synthetic|Instructions|sample|exit 1/);
});

test('two skills follow a shared resource edit under different paths and match live reads', async (t) => {
  const left = fixture(t),
    right = fixture(t);
  let shared = 'first canonical text';
  const skills = [
    [left, 'scripts/a.sh'],
    [right, 'references/b.txt'],
  ];
  const readSkill = (name) => bundle('document', { [name]: shared });
  for (const [skill, path] of skills) {
    skill.worker.result = readSkill(path);
    skill.review = await skill.run('preview');
  }
  shared = 'revised canonical text';
  for (const [skill, path] of skills) {
    const live = readSkill(path);
    skill.worker.result = live;
    await assert.rejects(skill.run('apply', skill.review.preview_id));
    const next = await skill.run('preview');
    assert.equal(next.digest, live.digest);
    assert.deepEqual(next.manifest, live.manifest);
    await skill.run('apply', next.preview_id);
    assert.equal(fs.readFileSync(join(skill.current, path), 'utf8'), live.resources[0].content);
  }
});

test('a mismatched dispatch receipt never moves the pointer and restart reconciles failure', async (t) => {
  const { run, worker, current } = fixture(t);
  const review = await run('preview');
  const steps = [];
  const original = worker.post;
  worker.post = async (url, options) => {
    const { step, operation_id } = JSON.parse(options.body);
    if (step) steps.push([step, operation_id]);
    if (step === 'dispatch')
      return Response.json({ status: 'pending', run_id: randomUUID(), operation_id: randomUUID() });
    return original(url, options);
  };
  await assert.rejects(run('apply', review.preview_id));
  assert.equal(fs.existsSync(current), false);
  await run('preview');
  assert.deepEqual(steps, [
    ['dispatch', steps[0][1]],
    ['failure', steps[0][1]],
  ]);
  assert.equal(fs.existsSync(current), false);
});
