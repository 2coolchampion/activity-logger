import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [, , option, base, ...extra] = process.argv;
if (option !== '--base' || !base || base.startsWith('-') || extra.length) {
  console.error('Usage: node .github/scripts/check-suppressions.mjs --base <ref>');
  process.exit(2);
}

const diff = execFileSync('git', [
  'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0',
  '--inter-hunk-context=0', '--find-renames', `${base}...HEAD`, '--',
], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 32 * 1024 * 1024,
});
const findings = [];

function hasReason(text) {
  return Boolean(text?.split('*/', 1)[0].trim());
}

function suppressionProblem(line) {
  // TypeScript accepts directives on a block comment's last line and allows a suffix.
  const directives = line.matchAll(/(?:\/\/\/?|\/\*+|^\s*\**)\s*(@ts-ignore|@ts-expect-error|biome-ignore(?:-all|-start|-end)?\b|eslint-disable(?:-next-line|-line)?\b)(.*?)(?=\*\/|$)/g);
  const commentReason = line.match(/(?:\/\/|\/\*)\s*suppression-reason:\s*(.*)/)?.[1];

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
for (const line of diff.split('\n')) {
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

if (findings.length) {
  writeFileSync(2, findings.join('\n') + '\n');
  process.exitCode = 1;
} else {
  console.log('Suppression check passed.');
}
