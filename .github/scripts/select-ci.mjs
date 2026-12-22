import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';

const { EVENT, BASE, FULL_PR, PR_NUMBER } = process.env;
let shared = true;

if (EVENT === 'pull_request') {
  if (!/^[a-f0-9]{40}$/.test(BASE ?? '')) throw new Error('Missing or invalid PR base');
  // Treat renames as delete + add so that both areas participate.
  const diff = execFileSync('git', [
    'diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames',
    '-z', BASE + '...HEAD', '--',
  ], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024 });
  const paths = diff.toString('utf8').split('\0');
  if (paths.pop() !== '') throw new Error('Incomplete Git path list');
  if (paths.length && paths.every(path => path.startsWith('web/'))) {
    shared = Boolean(PR_NUMBER && FULL_PR === PR_NUMBER);
  }
} else if (EVENT !== 'workflow_dispatch') {
  throw new Error('Unsupported CI event');
}

writeSync(1, `shared=${shared}\nbrowser=true\n`);
