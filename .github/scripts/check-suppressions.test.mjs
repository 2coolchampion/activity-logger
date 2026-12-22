import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('new suppressions require same-line reasons and never allow @ts-ignore', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'suppressions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'inherit' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'fixture');
  git('init', '-q');
  commit();

  function check(...lines) {
    writeFileSync(join(cwd, 'example.ts'), lines.map(line => '// ' + line).join('\n'));
    git('add', 'example.ts');
    commit();
    return spawnSync(process.execPath, [join(import.meta.dirname, 'check-suppressions.mjs'), '--base', 'HEAD^'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  }

  const bad = check('@ts-ignore suppression-reason: invalid input', '@ts-expect-error',
    'eslint-disable no-console', 'biome-ignore lint/style/noVar:', 'suppression-reason: too late');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /@ts-ignore is prohibited/);
  for (const directive of ['@ts-expect-error', 'eslint-disable', 'biome-ignore']) {
    assert.ok(bad.stderr.includes(directive + ' needs a non-empty same-line reason'), bad.stderr);
  }

  const good = check('@ts-expect-error suppression-reason: invalid input',
    'eslint-disable no-console -- CLI output', 'biome-ignore lint/style/noVar: legacy syntax fixture');
  assert.equal(good.status, 0, good.stderr);
});
