import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const check = process.argv[2] === '--check';
const wrangler = fileURLToPath(new URL('bin/wrangler.js', import.meta.resolve('wrangler/package.json')));
const sharedDeclarations = new Set();
const ambientDeclaration = /^(?:type StringifyValues<|declare module "\*\.)[\s\S]*?^\};?(?:\r?\n|$)/gm;

for (const [name, config, envInterface] of [
  ['deploy', 'wrangler.deploy.example.jsonc', 'DeployEnv'],
  ['local', 'wrangler.jsonc', 'LocalEnv'],
  ['query-fixture', 'wrangler.query-fixture.jsonc', 'QueryFixtureEnv'],
]) {
  const output = `worker-configuration.${name}.d.ts`;
  const args = ['types', ...(check ? ['--check'] : []), output,
    '--config', config, '--env-interface', envInterface, '--strict-vars=false', '--env-file=wrangler.types.env'];
  if (name !== 'deploy') args.push('--include-runtime=false', '--include-main-module=false');
  const { error, status } = spawnSync(process.execPath, [wrangler, ...args], { stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) {
    if (check) console.error('Run npm run types:generate to refresh the Worker declarations.');
    process.exit(status ?? 1);
  }

  if (!check) {
    const declarations = readFileSync(output, 'utf8')
      // Wrangler emits ESLint directives even for declarations outside the lint scope.
      .replace(/^\/\* eslint[-]disable \*\/\r?\n/gm, '')
      .replace(/[ \t]+\/\/ eslint[-]disable-line[ \t]*$/gm, '')
      // Wrangler repeats its global helper and default module declarations for each config.
      .replace(ambientDeclaration, (declaration) => {
        const key = declaration.trimEnd();
        if (sharedDeclarations.has(key)) return '';
        sharedDeclarations.add(key);
        return declaration;
      })
      .replace(/[ \t]+$/gm, '');
    writeFileSync(output, `${declarations.trimEnd()}\n`);
  }
}
