import { execFileSync } from 'node:child_process';

const [, , option, base, ...extra] = process.argv;
if (option !== '--base' || !base || base.startsWith('-') || extra.length) {
  console.error('Usage: node .github/scripts/check-suppressions.mjs --base <ref>');
  process.exit(2);
}

const git = (...args) => execFileSync('git', args, {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 32 * 1024 * 1024,
});
const range = `${base}...HEAD`;
const diff = (...args) => git('diff', '--no-ext-diff', '--no-textconv', '--no-color', ...args, range, '--');
const findings = [];

function hasReason(text) {
  return Boolean(text?.split('*/', 1)[0].trim());
}

function suppressionProblem(line) {
  // TypeScript accepts directives on a block comment's last line and allows a suffix.
  const directives = line.matchAll(/(?:\/\/\/?|\/\*+|^\s*\**)\s*(@ts-ignore|@ts-expect-error|biome-ignore(?:-all|-start|-end)?\b|eslint-disable(?:-next-line|-line)?\b)(.*?)(?=\*\/|$)/g);
  const annotation = line.match(/@(?:\w+:)?(?:kotlin\.)?Suppress\b/);
  const commentReason = line.match(/(?:\/\/|\/\*)\s*suppression-reason:\s*(.*)/)?.[1];
  if (annotation && !hasReason(commentReason)) return 'Suppress annotation needs a same-line suppression-reason comment';

  for (const [, directive, tail] of directives) {
    if (directive === '@ts-ignore') return `${directive} is prohibited`;
    const explicitReason = tail.match(/\bsuppression-reason:\s*(.*)/)?.[1];
    const biomeReason = directive.startsWith('biome-') ? tail.match(/^\s+[^:\s][^:]*:\s*(.*)/)?.[1] : undefined;
    const eslintReason = directive.startsWith('eslint-') ? tail.match(/\s--\s+(.*)/)?.[1] : undefined;
    if (![commentReason, explicitReason, biomeReason, eslintReason].some(hasReason)) {
      return `${directive} needs a non-empty same-line reason`;
    }
  }
}

let file;
let lineNumber;
for (const line of diff('--unified=0', '--inter-hunk-context=0', '--find-renames').split('\n')) {
  if (line.startsWith('diff --git ')) {
    lineNumber = undefined;
  } else if (line.startsWith('@@ ')) {
    lineNumber = Number(line.match(/ \+(\d+)/)?.[1]);
  } else if (lineNumber === undefined && line.startsWith('+++ ')) {
    file = line.slice(4).replace(/^b\//, '').trimEnd();
  } else if (lineNumber !== undefined && line.startsWith('+')) {
    const problem = suppressionProblem(line.slice(1));
    if (problem) findings.push(`${file}:${lineNumber}: ${problem}`);
    lineNumber++;
  } else if (lineNumber !== undefined && line.startsWith(' ')) {
    lineNumber++;
  }
}

function baselineIds(blob) {
  if (/^0+$/.test(blob)) return [];
  const xml = git('cat-file', 'blob', blob).replace(/<!--[\s\S]*?-->/g, '');
  return Array.from(xml.matchAll(/<ID\s*>([\s\S]*?)<\/ID\s*>/g), ([, id]) => id.trim());
}

// Compare individual IDs, including duplicate entries. A replacement can add
// a new suppression without increasing the size of the baseline.
const files = diff('--raw', '-z', '--no-abbrev', '--find-renames', '--diff-filter=MRT').split('\0');
for (let index = 0; index < files.length - 1;) {
  const [, , before, after, status] = files[index++].split(' ');
  let path = files[index++];
  if (status.startsWith('R')) path = files[index++];
  if (path !== 'detekt-baseline.xml' && !path.endsWith('/detekt-baseline.xml')) continue;

  const existing = new Map();
  for (const id of baselineIds(before)) existing.set(id, (existing.get(id) ?? 0) + 1);
  for (const id of baselineIds(after)) {
    const remaining = existing.get(id) ?? 0;
    if (remaining === 0) findings.push(`${path}: new Detekt baseline ID ${JSON.stringify(id)}`);
    else existing.set(id, remaining - 1);
  }
}

if (findings.length) {
  console.error(findings.join('\n'));
  process.exitCode = 1;
} else {
  console.log('Suppression check passed.');
}
