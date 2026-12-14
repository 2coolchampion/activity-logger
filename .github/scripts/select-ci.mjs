import { execFileSync } from 'node:child_process';

const { EVENT, BASE, HEAD_BRANCH, FULL_PR, PR_NUMBER } = process.env;
const suites = ['android', 'shared', 'worker', 'browser'];
const selected = new Set();

if (EVENT === 'pull_request') {
  if (!/^[a-f0-9]{40}$/.test(BASE ?? '')) throw new Error('Missing or invalid PR base');
  // Treat renames as delete + add so that both areas participate.
  const diff = execFileSync('git', [
    'diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames',
    '-z', BASE + '...HEAD', '--',
  ], { maxBuffer: 32 * 1024 * 1024 });
  const paths = diff.toString('utf8').split('\0');
  if (paths.pop() !== '') throw new Error('Incomplete Git path list');
  if (HEAD_BRANCH === 'feat/phase1-complete' && paths.some(p => p === 'app' || p.startsWith('app/'))) {
    throw new Error('app/ must remain unchanged on feat/phase1-complete');
  }
  for (const path of paths) {
    if (path.startsWith('web/')) {
      selected.add('browser');
    } else if (path.startsWith('agent-access/')) {
      selected.add('worker').add('browser');
    } else if (/^(app|config|gradle)\//.test(path) ||
        ['gradlew', 'gradlew.bat', 'gradle.properties', 'build.gradle.kts', 'settings.gradle.kts'].includes(path)) {
      selected.add('android').add('worker');
    } else {
      suites.forEach(s => selected.add(s));
    }
  }
  if (PR_NUMBER && FULL_PR === PR_NUMBER) suites.forEach(s => selected.add(s));
} else if (EVENT !== 'workflow_dispatch') {
  throw new Error('Unsupported CI event');
}

// Empty comparisons and manual verification both run everything.
for (const suite of suites) console.log(suite + '=' + (!selected.size || selected.has(suite)));
