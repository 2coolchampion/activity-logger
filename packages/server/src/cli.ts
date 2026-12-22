import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from './http.ts';

const { HOST = '127.0.0.1', PORT = '3001', KOLKO_DATA_DIR = './.kolko-data', KOLKO_STATIC_DIR } = process.env;
const cwd = process.env.INIT_CWD ?? process.cwd();
const dist = resolve(import.meta.dirname, '../../../web/dist');
const { server, close } = createServer({
  dataDir: resolve(cwd, KOLKO_DATA_DIR),
  staticDir: KOLKO_STATIC_DIR ? resolve(cwd, KOLKO_STATIC_DIR) : existsSync(dist) ? dist : undefined,
});

server.listen(Number(PORT), HOST, () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`Kolko listening on http://${HOST}:${address.port}`);
});
process.once('SIGINT', close);
process.once('SIGTERM', close);
