import { spawn } from 'node:child_process';

const port = process.env.KOLKO_SERVER_PORT || process.env.PORT || '3001';
const children = [
  spawn(process.execPath, ['packages/server/src/cli.ts'], { stdio: 'inherit', env: { ...process.env, PORT: port } }),
  spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'web'], { stdio: 'inherit' }),
];

function stop() {
  for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) child.once('close', code => {
  if (code) process.exitCode = code;
  stop();
});
