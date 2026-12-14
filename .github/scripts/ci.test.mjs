import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ci = readFileSync('.github/workflows/ci.yml', 'utf8').replaceAll('\r', '');
const script = resolve('.github/scripts/select-ci.mjs');
const all = 'android shared worker browser';
const pr = { EVENT: 'pull_request', PR_NUMBER: '42', FULL_PR: '', HEAD_BRANCH: 'sample' };

test('all jobs share the guarded route and never persist checkout credentials', () => {
  assert.match(ci, /runs-on: &route/);
  assert.equal(ci.match(/runs-on: \*route/g)?.length, 4);
  assert.equal(ci.match(/persist-credentials: false/g)?.length, 5);
  assert.equal(ci.match(/127\.0\.0\.1:5432:5432/g)?.length, 3);
  assert.doesNotMatch(ci, /pull_request_target/);
  assert.match(ci, /cache-disabled:.*self-hosted/);
  assert.equal(ci.match(/cache:.*github-hosted/g)?.length, 3);
  assert.doesNotMatch(ci, /  suppressions:/);
  assert.match(ci, /if: github.event_name == 'pull_request'\n        run: node .github\/scripts\/check-suppressions.mjs --base "\$BASE"/);
  assert.ok(ci.indexOf('check-suppressions.mjs') < ci.indexOf('id: paths'));
  assert.match(ci, /fetch-depth: 0/);
  for (const [job, key] of Object.entries({android:'android',vitest:'shared','agent-access':'worker',browser:'browser'})) {
    const block = ci.split('  ' + job + ':\n')[1].split('    runs-on:')[0];
    assert.match(block, /needs: changes/);
    assert.ok(block.includes("!cancelled() && needs.changes.result == 'success'"));
    assert.ok(block.includes("needs.changes.outputs." + key + " == 'true'"));
  }
});

test('real git selection, failed base, suppression policy and app guard', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-test-'));
  t.after(() => rmSync(cwd, { recursive:true, force:true }));
  const run = (bin, args, env = {}) => execFileSync(bin, args, {
    cwd, encoding:'utf8', env:{...process.env,...env}, stdio:'pipe'
  });
  const git = (...args) => run('git', args).trim();
  const file = (name, value = 'fixture') => {
    mkdirSync(resolve(cwd,name,'..'), {recursive:true});
    writeFileSync(join(cwd,name), value);
  };
  function commit() {
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture');
    return git('rev-parse','HEAD');
  }
  git('init','-q');
  file('web/old');
  let base = commit();
  const select = (extra = {}) => run(process.execPath,[script], { ...pr, BASE:base, ...extra })
    .trim().split(/\r?\n/).filter(s=>s.endsWith('=true')).map(s=>s.split('=')[0]).join(' ');
  for (const [path, expected] of [
    ['web/space é.txt','browser'], ['agent-access/src/x','worker browser'],
    ['app/a','android worker'], ['gradle/wrapper/x','android worker'],
    ['gradlew','android worker'], ['settings.gradle.kts','android worker'],
    ['gradle.properties','android worker'], ['build.gradle.kts','android worker'],
    ['config/detekt/x','android worker'], ['packages/a',all], ['package.json',all],
    ['package-lock.json',all], ['.github/workflows/ci.yml',all],
    ['.github/scripts/select-ci.mjs',all], ['unknown',all]
  ]) {
    file(path);
    const next = commit();
    assert.equal(select(), expected, path);
    if (path === 'app/a') assert.throws(()=>select({HEAD_BRANCH:'feat/phase1-complete',FULL_PR:'42'}));
    base = next;
  }
  renameSync(join(cwd,'web/old'),join(cwd,'app/new'));
  const renamed = commit();
  assert.equal(select(),'android worker browser');
  base = renamed;
  rmSync(join(cwd,'web/space é.txt'));
  const deleted = commit();
  assert.equal(select({FULL_PR:'43'}),'browser');
  assert.equal(select({FULL_PR:'42'}),all);
  assert.equal(select({EVENT:'workflow_dispatch',BASE:''}),all);
  for (const BASE of ['', 'a'.repeat(40)]) assert.throws(()=>select({BASE}));
  base = deleted;
  if (process.platform !== 'win32') {
    file('web/line\nbreak');
    const odd = commit();
    assert.equal(select(), 'browser');
    base = odd;
  }
  file('web/bad.ts', '// @ts-' + 'ignore');
  commit();
  assert.equal(select(),'browser');
  const policy = resolve('.github/scripts/check-suppressions.mjs');
  assert.throws(()=>run(process.execPath,[policy,'--base',base]), /prohibited/);
});
